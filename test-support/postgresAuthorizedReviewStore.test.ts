import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from '../server/testDatabase.js'
import type { AuthenticatedActor } from '../shared/authorizedReviewStore.js'
import type { FindingDecisionCommand } from '../shared/accountingWorkflowContracts.js'
import { createPostgresReviewFixture } from './postgresAuthorizedReviewStore.js'

const database = decideFromEnvironment()
if (!database.ok && process.env.LEDGEROPS_REQUIRE_POSTGRES === 'true') throw new Error(`Required PostgreSQL tests cannot run: ${database.reason}`)
const resources: Array<{ pool: pg.Pool; schema: IsolatedSchema }> = []
afterEach(async () => {
  for (const { pool, schema } of resources.splice(0)) {
    try { await pool.end() } finally { await schema.cleanup() }
  }
})

async function setup(afterAuthorization?: () => Promise<void>) {
  if (!database.ok) throw new Error('A safe test database is required.')
  const schema = await createIsolatedSchema(database.url)
  const pool = new pg.Pool({ connectionString: schema.url, max: 6 })
  resources.push({ pool, schema })
  await pool.query(`
    CREATE TABLE fixture_firm_memberships (firm_id text NOT NULL, actor_id text NOT NULL, active boolean NOT NULL, PRIMARY KEY (firm_id,actor_id));
    CREATE TABLE fixture_companies (firm_id text NOT NULL, id text NOT NULL, archived boolean NOT NULL, PRIMARY KEY (firm_id,id));
    CREATE TABLE fixture_grants (firm_id text NOT NULL, company_id text NOT NULL, actor_id text NOT NULL, active boolean NOT NULL, can_read boolean NOT NULL, can_write boolean NOT NULL, PRIMARY KEY (firm_id,company_id,actor_id), FOREIGN KEY (firm_id,actor_id) REFERENCES fixture_firm_memberships, FOREIGN KEY (firm_id,company_id) REFERENCES fixture_companies);
    CREATE TABLE fixture_reviews (firm_id text NOT NULL, company_id text NOT NULL, id text NOT NULL, version integer NOT NULL CHECK (version > 0), evidence text NOT NULL, decision text NOT NULL, PRIMARY KEY (firm_id,company_id,id), FOREIGN KEY (firm_id,company_id) REFERENCES fixture_companies);
    CREATE TABLE fixture_review_audit (id uuid PRIMARY KEY, firm_id text NOT NULL, company_id text NOT NULL, record_id text NOT NULL, resulting_version integer NOT NULL, event jsonb NOT NULL CHECK (event->>'reason' IS DISTINCT FROM 'fail-audit'), UNIQUE (firm_id,company_id,record_id,resulting_version), FOREIGN KEY (firm_id,company_id,record_id) REFERENCES fixture_reviews);
    CREATE FUNCTION reject_fixture_audit_changes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture audit is append-only'; END $$;
    CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON fixture_review_audit FOR EACH ROW EXECUTE FUNCTION reject_fixture_audit_changes();
    INSERT INTO fixture_firm_memberships VALUES ('firm','user',true),('firm','reader',true);
    INSERT INTO fixture_companies VALUES ('firm','company',false),('firm','other',false);
    INSERT INTO fixture_grants VALUES ('firm','company','user',true,true,true),('firm','company','reader',true,true,false);
    INSERT INTO fixture_reviews VALUES ('firm','company','finding',1,'evidence','open'),('firm','other','other-finding',1,'other-evidence','open');
  `)
  const fixture = createPostgresReviewFixture(pool, afterAuthorization)
  const scope = { firmId: 'firm', companyId: 'company' }
  const actor = fixture.issue('user')
  const command: FindingDecisionCommand = { kind: 'review.decide', recordId: 'finding', expectedVersion: 1, expectedEvidenceFingerprint: 'evidence', decision: 'dismissed', reason: 'Reviewed fictional evidence' }
  return { ...fixture, pool, scope, actor, command }
}

describe.skipIf(!database.ok)('PostgreSQL authorized review fixture', () => {
  it('enforces company ownership, active grants and archived write restrictions', async () => {
    const f = await setup()
    await expect(f.store.read({} as AuthenticatedActor, f.scope, 'finding')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.store.read(f.actor, { ...f.scope, companyId: 'other' }, 'other-finding')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.store.read(f.actor, { ...f.scope, firmId: 'other' }, 'finding')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    const reader = f.issue('reader')
    await expect(f.store.read(reader, f.scope, 'finding')).resolves.toBeDefined()
    await expect(f.store.decide(reader, f.scope, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await f.pool.query("INSERT INTO fixture_grants VALUES ('firm','other','user',true,true,true)")
    await expect(f.store.read(f.actor, { ...f.scope, companyId: 'other' }, 'finding')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await f.pool.query("UPDATE fixture_grants SET active=false WHERE actor_id='user' AND company_id='company'")
    await expect(f.store.decide(f.actor, f.scope, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await f.pool.query("UPDATE fixture_grants SET active=true WHERE actor_id='user' AND company_id='company'; UPDATE fixture_firm_memberships SET active=false WHERE actor_id='user'")
    await expect(f.store.read(f.actor, f.scope, 'finding')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await f.pool.query("UPDATE fixture_firm_memberships SET active=true WHERE actor_id='user'; UPDATE fixture_companies SET archived=true WHERE id='company'")
    await expect(f.store.decide(f.actor, f.scope, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect((await f.store.read(f.actor, f.scope, 'finding')).audit).toEqual([])
  })

  it('records complete append-only scoped audit alongside the decision', async () => {
    const f = await setup()
    const result = await f.store.decide(f.actor, f.scope, f.command)
    expect(result.record).toMatchObject({ ...f.scope, id: 'finding', version: 2, decision: 'dismissed' })
    expect(result.audit).toMatchObject({ ...f.scope, recordId: 'finding', actorId: 'user', action: 'review.decide', previousVersion: 1, resultingVersion: 2, evidenceFingerprint: 'evidence', previousDecision: 'open', decision: 'dismissed', reason: 'Reviewed fictional evidence' })
    expect(result.audit.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(Number.isFinite(Date.parse(result.audit.at))).toBe(true)
    expect((await f.store.read(f.actor, f.scope, 'finding')).audit).toEqual([result.audit])
    await expect(f.pool.query('UPDATE fixture_review_audit SET event = event')).rejects.toThrow('append-only')
    await expect(f.pool.query('DELETE FROM fixture_review_audit')).rejects.toThrow('append-only')
  })

  it('serializes competing writes and rejects stale duplicate operations', async () => {
    const f = await setup()
    const results = await Promise.allSettled([f.store.decide(f.actor, f.scope, f.command), f.store.decide(f.actor, f.scope, f.command)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'CONFLICT' } })
    await expect(f.store.decide(f.actor, f.scope, f.command)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect((await f.store.read(f.actor, f.scope, 'finding')).audit).toHaveLength(1)
  })

  it('rolls back the decision when audit insertion fails', async () => {
    const f = await setup()
    await expect(f.store.decide(f.actor, f.scope, { ...f.command, reason: 'fail-audit' })).rejects.toThrow()
    expect(await f.store.read(f.actor, f.scope, 'finding')).toMatchObject({ record: { version: 1, decision: 'open' }, audit: [] })
    await expect(f.store.decide(f.actor, f.scope, f.command)).resolves.toMatchObject({ record: { version: 2 } })
  })

  it('rejects invalid and stale evidence and malformed decisions without mutation', async () => {
    const f = await setup()
    await expect(f.store.decide(f.actor, f.scope, { ...f.command, expectedEvidenceFingerprint: 'old' })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.store.decide(f.actor, f.scope, { ...f.command, expectedEvidenceFingerprint: '' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(f.store.decide(f.actor, f.scope, { ...f.command, reason: ' ' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(f.store.decide(f.actor, f.scope, { ...f.command, expectedVersion: 4 })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await f.store.read(f.actor, f.scope, 'finding')).toMatchObject({ record: { version: 1 }, audit: [] })
  })

  it('holds authorization and archive row locks until commit', async () => {
    let resume!: () => void
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => { resume = resolve })
    const authorized = new Promise<void>((resolve) => { entered = resolve })
    const f = await setup(async () => { entered(); await waiting })
    const write = f.store.decide(f.actor, f.scope, f.command)
    try {
      await authorized
      for (const sql of [
        "UPDATE fixture_firm_memberships SET active=false WHERE actor_id='user'",
        "UPDATE fixture_grants SET active=false WHERE actor_id='user' AND company_id='company'",
        "UPDATE fixture_companies SET archived=true WHERE id='company'",
      ]) {
        const client = await f.pool.connect()
        try {
          await client.query("SET lock_timeout='100ms'")
          await expect(client.query(sql)).rejects.toMatchObject({ code: '55P03' })
        } finally { client.release() }
      }
    } finally { resume() }
    await expect(write).resolves.toMatchObject({ record: { version: 2 } })
  })

  it('waits for a concurrent revocation and denies the subsequent decision', async () => {
    const f = await setup()
    const client = await f.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("UPDATE fixture_grants SET active=false WHERE actor_id='user' AND company_id='company'")
      const decision = f.store.decide(f.actor, f.scope, f.command)
      await client.query('COMMIT')
      await expect(decision).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect((await f.pool.query('SELECT count(*)::int AS n FROM fixture_review_audit')).rows[0].n).toBe(0)
    } finally { client.release() }
  })
})
