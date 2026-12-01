import { randomUUID } from 'node:crypto'
import connectPgSimple from 'connect-pg-simple'
import session from 'express-session'
import pg from 'pg'
import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type QuickBooksGateway } from './app.js'
import { MemoryFirmStore, PostgresFirmStore, type FirmRole, type FirmStore, type MembershipStatus } from './firmStore.js'
import { migrations, runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'
import { provisionOwner } from './provisionOwner.js'
import { resolveOwnerMembership } from './ownerMembership.js'

const database = decideFromEnvironment()
const active: Array<{ schema: IsolatedSchema; pool: pg.Pool; store: PostgresFirmStore }> = []
afterEach(async () => {
  for (const item of active.splice(0)) {
    await item.store.close()
    await item.pool.end()
    await item.schema.cleanup()
  }
})

async function postgresStore() {
  if (!database.ok) throw new Error('A safe test database is required.')
  const schema = await createIsolatedSchema(database.url)
  const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
  const store = new PostgresFirmStore(schema.url)
  active.push({ schema, pool, store })
  await runMigrations(pool)
  return store
}

function contract(label: string, create: () => Promise<FirmStore>, skip: boolean) {
  describe.skipIf(skip)(`firm foundation contract: ${label}`, () => {
    it('creates firms, clients and issuer-qualified users without automatic memberships', async () => {
      const store = await create()
      const firm = await store.createFirm('One Firm')
      const other = await store.createFirm('Other Firm')
      const client = await store.createClient(firm.id, 'Client')
      const user = await store.createUser('https://issuer.example', 'subject')
      const otherIssuer = await store.createUser('https://other.example', 'subject')
      expect(user.id).not.toBe(otherIssuer.id)
      expect(await store.findUser(user.issuer, user.subject)).toEqual(user)
      expect(await store.findUser(user.issuer, 'unknown')).toBeNull()
      expect(await store.getClient(firm.id, client.id)).toEqual(client)
      expect(await store.getClient(other.id, client.id)).toBeNull()
      const originalName = client.name
      client.name = 'Changed locally'
      expect((await store.getClient(firm.id, client.id))?.name).toBe(originalName)
      expect(await store.activeClientMembership(firm.id, client.id, user.id)).toBeNull()
      const owner = await store.addFirmMember(firm.id, user.id, 'owner')
      expect(await store.activeClientMembership(firm.id, client.id, user.id)).toBeNull()
      await store.addClientMember(firm.id, client.id, user.id)
      expect(await store.activeClientMembership(firm.id, client.id, user.id)).toEqual(owner)
    })

    it('rejects duplicates, invalid membership values and missing references', async () => {
      const store = await create()
      const firm = await store.createFirm('Firm')
      const user = await store.createUser('https://issuer.example', 'subject')
      const client = await store.createClient(firm.id, 'Client')
      await expect(store.createUser(user.issuer, user.subject)).rejects.toThrow()
      await expect(store.createUser(' ', 'subject')).rejects.toThrow()
      await expect(store.createClient(randomUUID(), 'Client')).rejects.toThrow()
      await expect(store.addFirmMember(firm.id, randomUUID(), 'owner')).rejects.toThrow()
      await expect(store.addFirmMember(firm.id, user.id, 'admin' as FirmRole)).rejects.toThrow()
      await expect(store.addClientMember(firm.id, client.id, user.id)).rejects.toThrow()
      await store.addFirmMember(firm.id, user.id, 'bookkeeper')
      await expect(store.addFirmMember(firm.id, user.id, 'owner')).rejects.toThrow()
      await store.addClientMember(firm.id, client.id, user.id)
      await expect(store.addClientMember(firm.id, client.id, user.id)).rejects.toThrow()
      await expect(store.setFirmMemberStatus(firm.id, user.id, 'unknown' as MembershipStatus)).rejects.toThrow()
      await expect(store.setClientMemberStatus(firm.id, client.id, randomUUID(), 'revoked')).rejects.toThrow()
    })

    it('enforces same-firm references and revocation for every role', async () => {
      const store = await create()
      const first = await store.createFirm('First')
      const second = await store.createFirm('Second')
      const firstClient = await store.createClient(first.id, 'First client')
      const secondClient = await store.createClient(second.id, 'Second client')
      for (const role of ['owner', 'bookkeeper', 'client_viewer'] as const) {
        const user = await store.createUser('https://issuer.example', role)
        await store.addFirmMember(first.id, user.id, role)
        await expect(store.addClientMember(first.id, secondClient.id, user.id)).rejects.toThrow()
        await expect(store.addClientMember(second.id, secondClient.id, user.id)).rejects.toThrow()
        await store.addClientMember(first.id, firstClient.id, user.id)
        expect(await store.activeClientMembership(first.id, firstClient.id, user.id)).toMatchObject({ role })
        expect(await store.activeClientMembership(second.id, secondClient.id, user.id)).toBeNull()
        await store.setClientMemberStatus(first.id, firstClient.id, user.id, 'revoked')
        expect(await store.activeClientMembership(first.id, firstClient.id, user.id)).toBeNull()
        await store.setClientMemberStatus(first.id, firstClient.id, user.id, 'active')
        await store.setFirmMemberStatus(first.id, user.id, 'revoked')
        expect(await store.activeClientMembership(first.id, firstClient.id, user.id)).toBeNull()
        await store.setFirmMemberStatus(first.id, user.id, 'active')
        expect(await store.activeClientMembership(first.id, firstClient.id, user.id)).toMatchObject({ role })
      }
    })
  })
}

contract('memory', async () => new MemoryFirmStore(), false)
contract('postgres', postgresStore, !database.ok)

describe.skipIf(!database.ok)('PostgreSQL firm foundation migration', () => {
  it('rejects invalid owner provisioning without creating records', async () => {
    const store = await postgresStore()
    const { pool } = active[active.length - 1]
    const firm = await store.createFirm('Firm')
    for (const [firmId, issuer, subject] of [
      [firm.id, 'not-an-issuer', 'owner'],
      [firm.id, 'http://remote.example', 'owner'],
      [firm.id, 'https://issuer.example', ''],
      ['invalid', 'https://issuer.example', 'owner'],
    ]) await expect(provisionOwner(pool, firmId, issuer, subject)).rejects.toThrow()
    expect((await pool.query('SELECT count(*)::int AS count FROM firm_users')).rows[0].count).toBe(0)
    expect((await pool.query('SELECT count(*)::int AS count FROM firm_memberships')).rows[0].count).toBe(0)
  })

  it('serializes concurrent duplicate owner provisioning', async () => {
    const store = await postgresStore()
    const { pool, schema } = active[active.length - 1]
    const second = new pg.Pool({ connectionString: schema.url, max: 1 })
    try {
      const firm = await store.createFirm('Firm')
      const outcomes = await Promise.allSettled([
        provisionOwner(pool, firm.id, 'https://issuer.example', 'owner'),
        provisionOwner(second, firm.id, 'https://issuer.example', 'owner'),
      ])
      expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(outcomes.find((result) => result.status === 'rejected')).toMatchObject({ status: 'rejected', reason: { code: '23505' } })
      expect((await pool.query('SELECT count(*)::int AS count FROM firm_users')).rows[0].count).toBe(1)
      expect((await pool.query('SELECT count(*)::int AS count FROM firm_memberships')).rows[0].count).toBe(1)
    } finally { await second.end() }
  })

  it('preserves owner login across server and PostgreSQL session store recreation', async () => {
    const first = await postgresStore()
    const { pool, schema } = active[active.length - 1]
    const firm = await first.createFirm('Firm')
    await provisionOwner(pool, firm.id, 'https://issuer.example', 'owner')
    const owner = await first.findUser('https://issuer.example', 'owner')
    expect(owner).not.toBeNull()
    await pool.query('CREATE TABLE user_sessions (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamptz NOT NULL)')
    const PgStore = connectPgSimple(session)
    const sessions1 = new PgStore({ pool, tableName: 'user_sessions', pruneSessionInterval: false })
    const sessions2 = new PgStore({ pool, tableName: 'user_sessions', pruneSessionInterval: false })
    const second = new PostgresFirmStore(schema.url)
    const config = { production: false, appOrigin: 'http://localhost:5173', corsOrigins: new Set<string>(), allowedEmails: new Set(['owner@example.com']), sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent' }
    const authProvider = {
      beginLogin: async () => ({ url: 'https://issuer.example/authorize', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
      completeLogin: async () => ({ issuer: 'https://issuer.example', subject: 'owner', email: 'owner@example.com', emailVerified: true }),
    }
    const quickbooks = { getCompanyInfo: async () => ({ CompanyName: 'Test' }) } as unknown as QuickBooksGateway
    try {
      const app1 = createApp({ config, authProvider, firmStore: first, sessionStore: sessions1, quickbooks })
      const agent = request.agent(app1)
      await agent.get('/api/auth/login')
      const callback = await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })
      expect(callback.headers.location).toBe(`${config.appOrigin}/`)
      const cookie = (callback.headers['set-cookie'] as unknown as string[])[0].split(';')[0]
      const app2 = createApp({ config, authProvider, firmStore: second, sessionStore: sessions2, quickbooks })
      expect((await request(app2).get('/api/auth/session').set('Cookie', cookie)).body.authenticated).toBe(true)
      expect((await request(app2).get('/api/quickbooks/company').set('Cookie', cookie)).status).toBe(200)
      await second.setFirmMemberStatus(firm.id, owner!.id, 'revoked')
      expect((await request(app2).get('/api/quickbooks/company').set('Cookie', cookie)).status).toBe(401)
      const fresh = request.agent(app2)
      await fresh.get('/api/auth/login')
      expect((await fresh.get('/api/auth/callback').query({ state: 'state', code: 'code' })).headers.location).toContain('not_authorized')
    } finally {
      sessions1.close()
      sessions2.close()
      await second.close()
    }
  })

  it('provisions an existing firm owner atomically without reactivating memberships', async () => {
    const store = await postgresStore()
    const { pool } = active[active.length - 1]
    const firm = await store.createFirm('Firm')
    const existing = await store.createUser('https://issuer.example', 'owner')
    await expect(provisionOwner(pool, randomUUID(), 'https://issuer.example', 'missing-firm')).rejects.toThrow('Firm not found')
    expect(await store.findUser('https://issuer.example', 'missing-firm')).toBeNull()
    await provisionOwner(pool, firm.id, 'https://issuer.example', 'owner')
    const owner = await resolveOwnerMembership(store, { issuer: 'https://issuer.example', subject: 'owner' })
    expect(owner).toMatchObject({ firmId: firm.id, userId: existing.id, role: 'owner', status: 'active' })
    await provisionOwner(pool, firm.id, 'https://issuer.example', 'new-owner')
    expect(await resolveOwnerMembership(store, { issuer: 'https://issuer.example', subject: 'new-owner' })).toMatchObject({ firmId: firm.id, role: 'owner' })
    await store.setFirmMemberStatus(firm.id, owner!.userId, 'revoked')
    await expect(provisionOwner(pool, firm.id, 'https://issuer.example', 'owner')).rejects.toMatchObject({ code: '23505' })
    expect(await resolveOwnerMembership(store, { issuer: 'https://issuer.example', subject: 'owner' })).toBeNull()
    await pool.query(`CREATE FUNCTION reject_owner_provision() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'test rejection'; END; $$`)
    await pool.query(`CREATE TRIGGER reject_owner_provision BEFORE INSERT ON firm_memberships
      FOR EACH ROW EXECUTE FUNCTION reject_owner_provision()`)
    await expect(provisionOwner(pool, firm.id, 'https://issuer.example', 'rollback')).rejects.toThrow('test rejection')
    expect(await store.findUser('https://issuer.example', 'rollback')).toBeNull()
  })
  it('upgrades 004 without importing or altering existing demo and request data', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const store = new PostgresFirmStore(schema.url)
    active.push({ schema, pool, store })
    expect(await runMigrations(pool, migrations.slice(0, 4))).toEqual([1, 2, 3, 4])
    await pool.query(`INSERT INTO demo_entries (id,client_id,status,version,created_at,data) VALUES ('before-005','abc-plumbing','active',1,now(),'{"id":"before-005"}')`)
    const requestId = randomUUID()
    await pool.query(`INSERT INTO client_requests (id,source,client_id,status,version,data) VALUES ($1,'demo','abc-plumbing','Draft',1,'{"question":"preserve"}')`, [requestId])
    const history = (await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows
    const before = (await pool.query('SELECT * FROM demo_entries')).rows
    const requestsBefore = (await pool.query('SELECT * FROM client_requests')).rows
    expect(await runMigrations(pool, migrations.slice(0, 5))).toEqual([5])
    expect((await pool.query('SELECT * FROM demo_entries')).rows).toEqual(before)
    expect((await pool.query('SELECT * FROM client_requests')).rows).toEqual(requestsBefore)
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version <= 4 ORDER BY version')).rows).toEqual(history)
    for (const table of ['firms', 'firm_users', 'firm_memberships', 'firm_clients', 'client_memberships']) {
      const result = await pool.query(`SELECT count(*)::int AS count FROM ${pg.escapeIdentifier(table)}`)
      expect(result.rows[0].count).toBe(0)
    }
    expect(await runMigrations(pool, migrations.slice(0, 5))).toEqual([])
  })

  it('rolls back migration 005 when a later table conflicts', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const store = new PostgresFirmStore(schema.url)
    active.push({ schema, pool, store })
    await runMigrations(pool, migrations.slice(0, 4))
    await pool.query('CREATE TABLE firm_clients (marker text PRIMARY KEY)')
    await pool.query("INSERT INTO firm_clients VALUES ('preserve')")
    const tablesBefore = await schema.ownTables()
    const historyBefore = (await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows
    await expect(runMigrations(pool)).rejects.toMatchObject({ code: '42P07' })
    expect(await schema.ownTables()).toEqual(tablesBefore)
    expect((await pool.query('SELECT * FROM firm_clients')).rows).toEqual([{ marker: 'preserve' }])
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows).toEqual(historyBefore)
  })

  it('allows only one concurrent duplicate membership assignment', async () => {
    const first = await postgresStore()
    const { schema } = active[active.length - 1]
    const firm = await first.createFirm('Firm')
    const client = await first.createClient(firm.id, 'Client')
    const user = await first.createUser('https://issuer.example', 'subject')
    await first.addFirmMember(firm.id, user.id, 'bookkeeper')
    const second = new PostgresFirmStore(schema.url)
    try {
      const results = await Promise.allSettled([
        first.addClientMember(firm.id, client.id, user.id),
        second.addClientMember(firm.id, client.id, user.id),
      ])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      const rejected = results.find((result) => result.status === 'rejected')
      expect(rejected).toMatchObject({ status: 'rejected', reason: { code: '23505' } })
      expect(await second.activeClientMembership(firm.id, client.id, user.id)).toMatchObject({ role: 'bookkeeper' })
    } finally { await second.close() }
  })

  it('enforces foreign keys, uniqueness and membership checks at the database boundary', async () => {
    const store = await postgresStore()
    const { pool, schema } = active[active.length - 1]
    const outsideBefore = await schema.outsideSnapshot()
    const firm = await store.createFirm('One')
    const other = await store.createFirm('Other')
    const client = await store.createClient(firm.id, 'Client')
    const user = await store.createUser('https://issuer.example', 'subject')
    await store.addFirmMember(other.id, user.id, 'bookkeeper')
    await expect(pool.query("INSERT INTO client_memberships (firm_id,client_id,user_id,status) VALUES ($1,$2,$3,'active')", [other.id, client.id, user.id])).rejects.toMatchObject({ code: '23503' })
    await expect(pool.query("INSERT INTO firm_memberships (firm_id,user_id,role,status) VALUES ($1,$2,'admin','active')", [firm.id, user.id])).rejects.toMatchObject({ code: '23514' })
    await expect(pool.query("UPDATE firm_memberships SET status='unknown' WHERE firm_id=$1 AND user_id=$2", [other.id, user.id])).rejects.toMatchObject({ code: '23514' })
    await expect(pool.query("INSERT INTO client_memberships (firm_id,client_id,user_id,status) VALUES ($1,$2,$3,'active')", [firm.id, client.id, user.id])).rejects.toMatchObject({ code: '23503' })
    await store.addFirmMember(firm.id, user.id, 'owner')
    await store.addClientMember(firm.id, client.id, user.id)
    await expect(pool.query("INSERT INTO client_memberships (firm_id,client_id,user_id,status) VALUES ($1,$2,$3,'active')", [firm.id, client.id, user.id])).rejects.toMatchObject({ code: '23505' })
    await expect(pool.query("UPDATE client_memberships SET status='unknown' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [firm.id, client.id, user.id])).rejects.toMatchObject({ code: '23514' })
    await expect(pool.query('DELETE FROM firms WHERE id=$1', [firm.id])).rejects.toMatchObject({ code: '23503' })
    await expect(pool.query('INSERT INTO firm_users (id,oidc_issuer,oidc_subject) VALUES ($1,$2,$3)', [randomUUID(), user.issuer, user.subject])).rejects.toMatchObject({ code: '23505' })
    expect(await schema.outsideSnapshot()).toBe(outsideBefore)
  })

  it('persists memberships across recreated store connections', async () => {
    const store = await postgresStore()
    const { schema } = active[active.length - 1]
    const firm = await store.createFirm('Firm')
    const client = await store.createClient(firm.id, 'Client')
    const user = await store.createUser('https://issuer.example', 'subject')
    await store.addFirmMember(firm.id, user.id, 'owner')
    await store.addClientMember(firm.id, client.id, user.id)
    const reopened = new PostgresFirmStore(schema.url)
    try {
      expect(await reopened.findUser(user.issuer, user.subject)).toEqual(user)
      expect(await reopened.activeClientMembership(firm.id, client.id, user.id)).toMatchObject({ role: 'owner' })
      await reopened.setFirmMemberStatus(firm.id, user.id, 'revoked')
      expect(await store.activeClientMembership(firm.id, client.id, user.id)).toBeNull()
    } finally { await reopened.close() }
  })
})
