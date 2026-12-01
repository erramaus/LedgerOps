import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { validateFindingDecision } from '../shared/accountingWorkflowContracts.js'
import { ReviewStoreError, type AuthenticatedActor, type AuthorizedReviewStore, type ReviewAudit, type ReviewScope, type StoredReview } from '../shared/authorizedReviewStore.js'

// Isolated fictional test adapter, not an authentication provider or production store.
export function createPostgresReviewFixture(pool: pg.Pool, afterAuthorization?: () => Promise<void>) {
  const actors = new WeakMap<object, string>()
  const valid = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && value.length <= 200
  const authorize = async (client: pg.PoolClient, actor: AuthenticatedActor, scope: ReviewScope, write: boolean) => {
    if (!scope || !valid(scope.firmId) || !valid(scope.companyId)) throw new ReviewStoreError('INVALID', 'Invalid company scope.')
    const identity = typeof actor === 'object' && actor !== null ? actors.get(actor) : undefined
    if (!identity) throw new ReviewStoreError('FORBIDDEN', 'Access denied.')
    const result = await client.query<{ can_read: boolean; can_write: boolean; archived: boolean }>(
      `SELECT g.can_read,g.can_write,c.archived FROM fixture_firm_memberships m
       JOIN fixture_grants g ON g.firm_id=m.firm_id AND g.actor_id=m.actor_id
       JOIN fixture_companies c ON c.firm_id=g.firm_id AND c.id=g.company_id
       WHERE m.firm_id=$1 AND c.id=$2 AND m.actor_id=$3 AND m.active AND g.active
       FOR SHARE OF m,g,c`, [scope.firmId, scope.companyId, identity])
    const grant = result.rows[0]
    if (!grant || (write ? !grant.can_write || grant.archived : !grant.can_read)) throw new ReviewStoreError('FORBIDDEN', 'Access denied.')
    if (afterAuthorization) await afterAuthorization()
    return identity
  }
  async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Transaction failed and rollback was not confirmed.')
      }
      throw error
    } finally { client.release() }
  }
  type Row = { firm_id: string; company_id: string; id: string; version: number; evidence: string; decision: StoredReview['decision'] }
  const fromRow = (row: Row): StoredReview => ({ firmId: row.firm_id, companyId: row.company_id, id: row.id, version: row.version, evidenceFingerprint: row.evidence, decision: row.decision })
  const load = async (client: pg.PoolClient, scope: ReviewScope, id: string, lock: boolean) => {
    if (!valid(id)) throw new ReviewStoreError('INVALID', 'Invalid record ID.')
    const result = await client.query<Row>(`SELECT * FROM fixture_reviews WHERE firm_id=$1 AND company_id=$2 AND id=$3 ${lock ? 'FOR UPDATE' : 'FOR SHARE'}`, [scope.firmId, scope.companyId, id])
    if (!result.rows[0]) throw new ReviewStoreError('NOT_FOUND', 'Review finding unavailable.')
    return fromRow(result.rows[0])
  }
  const store: AuthorizedReviewStore = {
    read: (actor, scope, id) => transaction(async (client) => {
      await authorize(client, actor, scope, false)
      const record = await load(client, scope, id, false)
      const result = await client.query<{ event: ReviewAudit }>('SELECT event FROM fixture_review_audit WHERE firm_id=$1 AND company_id=$2 AND record_id=$3 ORDER BY resulting_version', [scope.firmId, scope.companyId, id])
      return { record, audit: result.rows.map((row) => row.event) }
    }),
    decide: (actor, scope, command) => transaction(async (client) => {
      const identity = await authorize(client, actor, scope, true)
      if (!command || command.kind !== 'review.decide' || !valid(command.recordId) || !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 1 || command.expectedVersion >= 2147483647) {
        throw new ReviewStoreError('INVALID', 'Invalid review command.')
      }
      const current = await load(client, scope, command.recordId, true)
      if (current.version !== command.expectedVersion) throw new ReviewStoreError('CONFLICT', 'Review finding changed.')
      const validation = validateFindingDecision(command, current.evidenceFingerprint)
      if (!validation.ok) throw new ReviewStoreError(validation.code, validation.message)
      const next = { ...current, version: current.version + 1, decision: command.decision }
      const audit: ReviewAudit = {
        id: randomUUID(), firmId: scope.firmId, companyId: scope.companyId, recordId: current.id,
        actorId: identity, action: 'review.decide', previousVersion: current.version, resultingVersion: next.version,
        at: new Date().toISOString(), evidenceFingerprint: current.evidenceFingerprint,
        previousDecision: current.decision, decision: command.decision,
        ...(command.reason?.trim() ? { reason: command.reason.trim() } : {}),
      }
      await client.query('UPDATE fixture_reviews SET version=$1,decision=$2 WHERE firm_id=$3 AND company_id=$4 AND id=$5', [next.version, next.decision, scope.firmId, scope.companyId, current.id])
      await client.query('INSERT INTO fixture_review_audit (id,firm_id,company_id,record_id,resulting_version,event) VALUES ($1,$2,$3,$4,$5,$6)', [audit.id, scope.firmId, scope.companyId, current.id, next.version, audit])
      return { record: next, audit }
    }),
  }
  return {
    store,
    issue(actorId: string): AuthenticatedActor {
      if (!valid(actorId)) throw new Error('Invalid fictional actor.')
      const token = Object.freeze({})
      actors.set(token, actorId)
      return token as AuthenticatedActor
    },
  }
}
