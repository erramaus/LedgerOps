import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { validateFindingDecision, type FindingDecisionCommand } from '../shared/accountingWorkflowContracts.js'
import { ReviewStoreError, type ReviewAudit, type StoredReview } from '../shared/authorizedReviewStore.js'
import { isFirmRequestId, isFirmRequestVersion } from '../shared/firmClientRequests.js'
import { SESSION_ABSOLUTE_MS } from './config.js'
import { validateOwnerIdentity } from './ownerMembership.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const text = (value: unknown, limit: number) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit

declare const authenticatedReviewActorBrand: unique symbol
export type AuthenticatedReviewActor = {
  readonly [authenticatedReviewActorBrand]: true
}
type ActorIdentity = Readonly<{
  issuer: string
  subject: string
  firmId: string
  userId: string
  expiresAt: number
}>
const issuedActors = new WeakMap<object, ActorIdentity>()

const objectValue = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Call only after real-session auth. Dev-bypass sessions have no ownerIdentity and are rejected. */
export function authenticatedReviewActorFromSession(session: unknown): AuthenticatedReviewActor {
  const identity = objectValue(session) ? session.ownerIdentity : undefined
  const user = objectValue(session) ? session.user : undefined
  const issuer = objectValue(identity) ? identity.issuer : undefined
  const firmId = objectValue(identity) ? identity.firmId : undefined
  const userId = objectValue(identity) ? identity.userId : undefined
  const subject = objectValue(user) ? user.sub : undefined
  const authenticatedAt = objectValue(session) ? session.authenticatedAt : undefined
  if (typeof issuer !== 'string' || !text(issuer, 2048) || typeof subject !== 'string' || !text(subject, 255)
    || typeof firmId !== 'string' || typeof userId !== 'string'
    || !uuid.test(firmId) || !uuid.test(userId) || typeof authenticatedAt !== 'number'
    || !Number.isSafeInteger(authenticatedAt) || authenticatedAt <= 0
    || authenticatedAt > Date.now() || Date.now() - authenticatedAt >= SESSION_ABSOLUTE_MS) {
    throw new ReviewStoreError('FORBIDDEN', 'Authenticated owner session required.')
  }
  try { validateOwnerIdentity({ issuer, subject }) } catch {
    throw new ReviewStoreError('FORBIDDEN', 'Authenticated owner session required.')
  }
  const token = Object.freeze({})
  issuedActors.set(token, Object.freeze({ issuer, subject, firmId, userId, expiresAt: authenticatedAt + SESSION_ABSOLUTE_MS }))
  return token as AuthenticatedReviewActor
}

export interface CompanyReviewDecisionStore {
  read(actor: AuthenticatedReviewActor, companyId: string, findingId: string): Promise<{ record: StoredReview; audit: ReviewAudit[] }>
  decide(actor: AuthenticatedReviewActor, companyId: string, command: FindingDecisionCommand): Promise<{ record: StoredReview; audit: ReviewAudit }>
  close(): Promise<void>
}

type DecisionRow = {
  firm_id: string
  company_id: string
  finding_id: string
  evidence_fingerprint: string
  decision: StoredReview['decision']
  version: number
}
type AuditRow = {
  id: string
  firm_id: string
  company_id: string
  finding_id: string
  actor_id: string
  previous_version: number
  resulting_version: number
  evidence_fingerprint: string
  previous_decision: StoredReview['decision']
  decision: ReviewAudit['decision']
  reason: string | null
  created_at: Date
}

const reviewFromRow = (row: DecisionRow): StoredReview => ({
  firmId: row.firm_id,
  companyId: row.company_id,
  id: row.finding_id,
  version: row.version,
  evidenceFingerprint: row.evidence_fingerprint,
  decision: row.decision,
})
const auditFromRow = (row: AuditRow): ReviewAudit => ({
  id: row.id,
  firmId: row.firm_id,
  companyId: row.company_id,
  recordId: row.finding_id,
  actorId: row.actor_id,
  action: 'review.decide',
  previousVersion: row.previous_version,
  resultingVersion: row.resulting_version,
  at: new Date(row.created_at).toISOString(),
  evidenceFingerprint: row.evidence_fingerprint,
  previousDecision: row.previous_decision,
  decision: row.decision,
  ...(row.reason === null ? {} : { reason: row.reason }),
})

/** PostgreSQL adapter for server-authenticated owners; intentionally not mounted on any route. */
export class PostgresCompanyReviewDecisionStore implements CompanyReviewDecisionStore {
  private readonly pool: pg.Pool

  constructor(databaseUrl: string, private readonly now: () => Date = () => new Date()) {
    this.pool = new pg.Pool({ connectionString: databaseUrl })
    this.pool.on('error', () => console.error('[company review decisions] idle database connection error; details suppressed.'))
  }

  private async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Company review transaction failed and rollback was not confirmed.')
      }
      throw error
    } finally { client.release() }
  }

  private async authorize(client: pg.PoolClient, actor: AuthenticatedReviewActor, companyId: string, write: boolean) {
    const identity = typeof actor === 'object' && actor !== null ? issuedActors.get(actor) : undefined
    if (!identity || !text(identity.issuer, 2048) || !text(identity.subject, 255)
      || !uuid.test(identity.firmId) || !uuid.test(identity.userId) || Date.now() >= identity.expiresAt) {
      throw new ReviewStoreError('FORBIDDEN', 'Authenticated owner session required.')
    }
    if (!isFirmRequestId(companyId)) {
      throw new ReviewStoreError('INVALID', 'Invalid authenticated company context.')
    }
    const memberships = await client.query<{ firm_id: string; role: string }>(
      `SELECT fm.firm_id,fm.role
       FROM firm_users fu
       JOIN firm_memberships fm ON fm.user_id=fu.id
       WHERE fu.oidc_issuer=$1 AND fu.oidc_subject=$2 AND fu.id=$3 AND fm.status='active'
       ORDER BY fm.firm_id
       FOR UPDATE OF fu,fm`,
      [identity.issuer, identity.subject, identity.userId],
    )
    if (memberships.rows.length !== 1 || memberships.rows[0].firm_id !== identity.firmId || memberships.rows[0].role !== 'owner') {
      throw new ReviewStoreError('FORBIDDEN', 'Company access denied.')
    }
    const access = await client.query<{ archived: boolean }>(
      `SELECT fc.archived
       FROM client_memberships cm
       JOIN firm_clients fc ON fc.firm_id=cm.firm_id AND fc.id=cm.client_id
       WHERE cm.firm_id=$1 AND cm.client_id=$2 AND cm.user_id=$3 AND cm.status='active'
       FOR SHARE OF cm, fc`,
      [identity.firmId, companyId, identity.userId],
    )
    const row = access.rows[0]
    if (!row || (write && row.archived)) throw new ReviewStoreError('FORBIDDEN', 'Company access denied.')
    return identity
  }

  private async load(client: pg.PoolClient, firmId: string, companyId: string, findingId: string, lock: boolean) {
    if (!text(findingId, 300)) throw new ReviewStoreError('INVALID', 'Invalid review finding ID.')
    const result = await client.query<DecisionRow>(
      `SELECT firm_id,company_id,finding_id,evidence_fingerprint,decision,version
       FROM firm_review_decisions
       WHERE firm_id=$1 AND company_id=$2 AND finding_id=$3 ${lock ? 'FOR UPDATE' : 'FOR SHARE'}`,
      [firmId, companyId, findingId],
    )
    if (!result.rows[0]) throw new ReviewStoreError('NOT_FOUND', 'Review finding unavailable.')
    return reviewFromRow(result.rows[0])
  }

  async read(actor: AuthenticatedReviewActor, companyId: string, findingId: string) {
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, false)
      const record = await this.load(client, identity.firmId, companyId, findingId, false)
      const history = await client.query<AuditRow>(
        `SELECT id,firm_id,company_id,finding_id,actor_id,previous_version,resulting_version,
                evidence_fingerprint,previous_decision,decision,reason,created_at
         FROM firm_review_decision_audit
         WHERE firm_id=$1 AND company_id=$2 AND finding_id=$3
         ORDER BY resulting_version`,
        [identity.firmId, companyId, findingId],
      )
      return { record, audit: history.rows.map(auditFromRow) }
    })
  }

  async decide(actor: AuthenticatedReviewActor, companyId: string, command: FindingDecisionCommand) {
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true)
      if (!command || command.kind !== 'review.decide' || !text(command.recordId, 300)
        || !isFirmRequestVersion(command.expectedVersion)) {
        throw new ReviewStoreError('INVALID', 'Invalid review decision command.')
      }
      const current = await this.load(client, identity.firmId, companyId, command.recordId, true)
      if (current.version !== command.expectedVersion) throw new ReviewStoreError('CONFLICT', 'Review finding changed.')
      const validation = validateFindingDecision(command, current.evidenceFingerprint)
      if (!validation.ok) throw new ReviewStoreError(validation.code, validation.message)
      const next = { ...current, version: current.version + 1, decision: command.decision }
      const timestamp = this.now()
      if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) throw new ReviewStoreError('STORAGE_FAILURE', 'Review decision timestamp is unavailable.')
      const auditId = randomUUID()
      await client.query(
        `UPDATE firm_review_decisions SET decision=$1,version=$2,updated_at=$3
         WHERE firm_id=$4 AND company_id=$5 AND finding_id=$6`,
        [next.decision, next.version, timestamp, identity.firmId, companyId, current.id],
      )
      const inserted = await client.query<AuditRow>(
        `INSERT INTO firm_review_decision_audit
         (id,firm_id,company_id,finding_id,actor_id,action,previous_version,resulting_version,
          evidence_fingerprint,previous_decision,decision,reason,created_at)
         VALUES ($1,$2,$3,$4,$5,'review.decide',$6,$7,$8,$9,$10,$11,$12)
         RETURNING id,firm_id,company_id,finding_id,actor_id,previous_version,resulting_version,
                   evidence_fingerprint,previous_decision,decision,reason,created_at`,
        [auditId, identity.firmId, companyId, current.id, identity.userId, current.version, next.version,
          current.evidenceFingerprint, current.decision, next.decision, command.reason?.trim() || null, timestamp],
      )
      return { record: next, audit: auditFromRow(inserted.rows[0]) }
    })
  }

  async close() {
    await this.pool.end()
  }
}
