import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { type AuthenticatedReviewActor, authenticatedReviewActorFromSession, PostgresCompanyReviewDecisionStore } from './companyReviewDecisionStore.js'
import { runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'
import type { FindingDecisionCommand } from '../shared/accountingWorkflowContracts.js'

const database = decideFromEnvironment()
if (!database.ok && process.env.LEDGEROPS_REQUIRE_POSTGRES === 'true') {
  throw new Error(`Required company review PostgreSQL tests cannot run: ${database.reason}`)
}

type Active = { schema: IsolatedSchema; pool: pg.Pool; store: PostgresCompanyReviewDecisionStore }
const active: Active[] = []

afterEach(async () => {
  for (const resource of active.splice(0)) {
    await resource.store.close()
    await resource.pool.end()
    await resource.schema.cleanup()
  }
})

async function setup() {
  if (!database.ok) throw new Error('A safe PostgreSQL test database is required.')
  const schema = await createIsolatedSchema(database.url)
  const pool = new pg.Pool({ connectionString: schema.url, max: 8 })
  await runMigrations(pool)

  const firmId = randomUUID()
  const otherFirmId = randomUUID()
  const companyId = randomUUID()
  const otherCompanyId = randomUUID()
  const foreignCompanyId = randomUUID()
  const userId = randomUUID()
  const unauthorizedUserId = randomUUID()
  const issuer = 'https://issuer.example'
  const subject = `subject-${randomUUID()}`
  const findingId = `finding-${randomUUID()}`
  await pool.query('INSERT INTO firms(id,name) VALUES($1,$2),($3,$4)', [firmId, 'Fictional firm', otherFirmId, 'Other fictional firm'])
  await pool.query('INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3),($4,$2,$5)', [userId, issuer, subject, unauthorizedUserId, `unauthorized-${randomUUID()}`])
  await pool.query(
    "INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active'),($1,$3,'owner','active')",
    [firmId, userId, unauthorizedUserId],
  )
  await pool.query(
    'INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3),($4,$2,$5),($6,$7,$8)',
    [companyId, firmId, 'Fictional company', otherCompanyId, 'Other fictional company', foreignCompanyId, otherFirmId, 'Foreign company'],
  )
  await pool.query("INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')", [firmId, companyId, userId])
  await pool.query(
    `INSERT INTO firm_review_decisions(firm_id,company_id,finding_id,evidence_fingerprint,decision,version)
     VALUES($1,$2,$3,'fictional-evidence-v1','open',1)`,
    [firmId, companyId, findingId],
  )

  const storeName = `review_store_${randomUUID().replaceAll('-', '')}`
  const storeUrl = new URL(schema.url)
  storeUrl.searchParams.set('application_name', storeName)
  const store = new PostgresCompanyReviewDecisionStore(storeUrl.toString(), () => new Date('2026-12-01T12:00:00.000Z'))
  const resource = { schema, pool, store }
  active.push(resource)
  const actor = (user: string, sub: string) => authenticatedReviewActorFromSession({
    user: { sub },
    ownerIdentity: { issuer, firmId, userId: user },
    authenticatedAt: Date.now() - 1_000,
  })
  const owner = actor(userId, subject)
  const command: FindingDecisionCommand = {
    kind: 'review.decide',
    recordId: findingId,
    expectedVersion: 1,
    expectedEvidenceFingerprint: 'fictional-evidence-v1',
    decision: 'dismissed',
    reason: 'Reviewed fictional evidence',
  }
  return {
    ...resource, firmId, otherFirmId, companyId, otherCompanyId, foreignCompanyId, userId, unauthorizedUserId,
    issuer, subject, findingId, owner, actor, command, storeName,
  }
}

async function waitForLock(pool: pg.Pool, applicationName: string) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await pool.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE application_name=$1 AND wait_event_type='Lock'`,
      [applicationName],
    )
    if (result.rowCount) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

describe.skipIf(!database.ok)('PostgreSQL authenticated company review decisions', () => {
  it('requires an opaque server-session actor and active firm and company membership', async () => {
    const f = await setup()
    const ungranted = f.actor(f.unauthorizedUserId, `unauthorized-${f.subject}`)
    await expect(f.store.read({} as AuthenticatedReviewActor, f.companyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.store.read(ungranted, f.companyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.store.read(f.actor(f.userId, 'another-subject'), f.companyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.store.read(f.owner, f.companyId, f.findingId)).resolves.toMatchObject({ record: { firmId: f.firmId, companyId: f.companyId, id: f.findingId } })
    await f.pool.query("UPDATE client_memberships SET status='revoked' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [f.firmId, f.companyId, f.userId])
    await expect(f.store.decide(f.owner, f.companyId, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await f.pool.query("UPDATE client_memberships SET status='active' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [f.firmId, f.companyId, f.userId])
    await f.pool.query("UPDATE firm_memberships SET status='revoked' WHERE firm_id=$1 AND user_id=$2", [f.firmId, f.userId])
    await expect(f.store.read(f.owner, f.companyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('rejects cross-company and cross-firm scope substitution', async () => {
    const f = await setup()
    await expect(f.store.read(f.owner, f.otherCompanyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.store.read(f.owner, f.foreignCompanyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    const otherFirmActor = authenticatedReviewActorFromSession({
      user: { sub: f.subject },
      ownerIdentity: { issuer: f.issuer, firmId: f.otherFirmId, userId: f.userId },
      authenticatedAt: Date.now() - 1_000,
    })
    await expect(f.store.read(otherFirmActor, f.companyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect((await f.store.read(f.owner, f.companyId, f.findingId)).audit).toEqual([])
    await f.pool.query("INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active')", [f.otherFirmId, f.userId])
    await expect(f.store.read(f.owner, f.companyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('allows authorized archived reads but denies all archived-company writes', async () => {
    const f = await setup()
    await f.pool.query('UPDATE firm_clients SET archived=true,version=version+1 WHERE firm_id=$1 AND id=$2', [f.firmId, f.companyId])
    await expect(f.store.read(f.owner, f.companyId, f.findingId)).resolves.toMatchObject({ record: { version: 1 }, audit: [] })
    await expect(f.store.decide(f.owner, f.companyId, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('persists versioned decision and complete immutable company-scoped audit', async () => {
    const f = await setup()
    const result = await f.store.decide(f.owner, f.companyId, f.command)
    expect(result.record).toMatchObject({ firmId: f.firmId, companyId: f.companyId, id: f.findingId, version: 2, decision: 'dismissed' })
    expect(result.audit).toMatchObject({
      firmId: f.firmId, companyId: f.companyId, recordId: f.findingId, actorId: f.userId,
      action: 'review.decide', previousVersion: 1, resultingVersion: 2,
      evidenceFingerprint: 'fictional-evidence-v1', previousDecision: 'open',
      decision: 'dismissed', reason: 'Reviewed fictional evidence', at: '2026-12-01T12:00:00.000Z',
    })
    await expect(f.store.read(f.owner, f.companyId, f.findingId)).resolves.toMatchObject({ audit: [result.audit] })
    await expect(f.pool.query('UPDATE firm_review_decision_audit SET decision=decision')).rejects.toMatchObject({ code: '55000' })
    await expect(f.pool.query('DELETE FROM firm_review_decision_audit')).rejects.toMatchObject({ code: '55000' })
    await expect(f.pool.query('TRUNCATE firm_review_decision_audit')).rejects.toMatchObject({ code: '55000' })
  })

  it('allows exactly one concurrent update and rejects duplicate stale operations', async () => {
    const f = await setup()
    const results = await Promise.allSettled([
      f.store.decide(f.owner, f.companyId, f.command),
      f.store.decide(f.owner, f.companyId, f.command),
    ])
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((item) => item.status === 'rejected')).toMatchObject({ reason: { code: 'CONFLICT' } })
    await expect(f.store.decide(f.owner, f.companyId, f.command)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect((await f.store.read(f.owner, f.companyId, f.findingId)).audit).toHaveLength(1)
  })

  it('rolls back decision changes when audit insertion fails', async () => {
    const f = await setup()
    await f.pool.query(`
      CREATE FUNCTION fail_company_review_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.reason='fictional-audit-failure' THEN RAISE EXCEPTION 'injected audit failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_company_review_audit BEFORE INSERT ON firm_review_decision_audit
      FOR EACH ROW EXECUTE FUNCTION fail_company_review_audit();
    `)
    await expect(f.store.decide(f.owner, f.companyId, { ...f.command, reason: 'fictional-audit-failure' })).rejects.toThrow()
    await expect(f.store.read(f.owner, f.companyId, f.findingId)).resolves.toMatchObject({ record: { version: 1, decision: 'open' }, audit: [] })
  })

  it('rejects stale evidence, invalid decisions and invalid versions without writes', async () => {
    const f = await setup()
    await expect(f.store.decide(f.owner, f.companyId, { ...f.command, expectedEvidenceFingerprint: 'stale-evidence' })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.store.decide(f.owner, f.companyId, { ...f.command, expectedEvidenceFingerprint: '' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(f.store.decide(f.owner, f.companyId, { ...f.command, expectedVersion: 0 })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(f.store.decide(f.owner, f.companyId, { ...f.command, decision: 'dismissed', reason: '  ' })).rejects.toMatchObject({ code: 'INVALID' })
    expect(await f.store.read(f.owner, f.companyId, f.findingId)).toMatchObject({ record: { version: 1 }, audit: [] })
  })

  it('holds firm, company grant and archive locks through commit, and checks prior revocations', async () => {
    const f = await setup()
    const blocker = await f.pool.connect()
    const revokers = ['firm_memberships', 'client_memberships', 'firm_clients'].map((table) => {
      const applicationName = `review_revoke_${randomUUID().replaceAll('-', '')}`
      const url = new URL(f.schema.url)
      url.searchParams.set('application_name', applicationName)
      return { applicationName, pool: new pg.Pool({ connectionString: url.toString(), max: 1 }), table }
    })
    let decision: Promise<unknown> | undefined
    let revocations: Promise<unknown>[] = []
    try {
      await blocker.query('BEGIN')
      await blocker.query('SELECT finding_id FROM firm_review_decisions WHERE firm_id=$1 AND company_id=$2 AND finding_id=$3 FOR UPDATE', [f.firmId, f.companyId, f.findingId])
      decision = f.store.decide(f.owner, f.companyId, f.command)
      expect(await waitForLock(f.pool, f.storeName)).toBe(true)
      revocations = revokers.map(({ pool, table }) => {
        if (table === 'firm_memberships') return pool.query("UPDATE firm_memberships SET status='revoked' WHERE firm_id=$1 AND user_id=$2", [f.firmId, f.userId])
        if (table === 'client_memberships') return pool.query("UPDATE client_memberships SET status='revoked' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [f.firmId, f.companyId, f.userId])
        return pool.query('UPDATE firm_clients SET archived=true,version=version+1 WHERE firm_id=$1 AND id=$2', [f.firmId, f.companyId])
      })
      expect(await Promise.all(revokers.map(({ applicationName }) => waitForLock(f.pool, applicationName)))).toEqual([true, true, true])
      await blocker.query('COMMIT')
      await expect(decision).resolves.toMatchObject({ record: { version: 2 } })
      decision = undefined
      await Promise.all(revocations)
      revocations = []
      await expect(f.store.read(f.owner, f.companyId, f.findingId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    } finally {
      await blocker.query('ROLLBACK')
      if (decision) await decision.catch(() => undefined)
      await Promise.all(revocations.map((pending) => pending.catch(() => undefined)))
      blocker.release()
      await Promise.all(revokers.map(({ pool }) => pool.end()))
    }
  })
})
