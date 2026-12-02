import { randomUUID } from 'node:crypto'
import pg from 'pg'
import request from 'supertest'
import session from 'express-session'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type QuickBooksGateway } from './app.js'
import type { CompanyManagementStore } from './companyManagement.js'
import { CompanyAccessError, CompanyConflictError, MemoryFirmStore, PostgresFirmStore, type FirmStore } from './firmStore.js'
import { MemoryFirmClientRequestStore, PostgresFirmClientRequestStore, type FirmClientRequestStore } from './firmClientRequestStore.js'
import { migrations, runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
const active: Array<{ schema: IsolatedSchema; pool: pg.Pool; firms: PostgresFirmStore; requests: PostgresFirmClientRequestStore }> = []
afterEach(async () => {
  for (const item of active.splice(0)) {
    await item.requests.close()
    await item.firms.close()
    await item.pool.end()
    await item.schema.cleanup()
  }
})
type Stores = { firms: FirmStore & CompanyManagementStore; requests: FirmClientRequestStore }
async function memory(): Promise<Stores> {
  const firms = new MemoryFirmStore()
  return { firms, requests: new MemoryFirmClientRequestStore(firms) }
}
async function postgres(): Promise<Stores> {
  if (!database.ok) throw new Error('A safe test database is required.')
  const schema = await createIsolatedSchema(database.url)
  const pool = new pg.Pool({ connectionString: schema.url })
  const firms = new PostgresFirmStore(schema.url)
  const requests = new PostgresFirmClientRequestStore(schema.url)
  active.push({ schema, pool, firms, requests })
  await runMigrations(pool)
  return { firms, requests }
}
async function seed(firms: FirmStore) {
  const firm = await firms.createFirm('Firm')
  const other = await firms.createFirm('Other')
  const user = await firms.createUser('https://issuer.example', 'owner')
  await firms.addFirmMember(firm.id, user.id, 'owner')
  return { context: { firmId: firm.id, userId: user.id }, other }
}
function contract(label: string, setup: () => Promise<Stores>, skip: boolean) {
  describe.skipIf(skip)(`company management contract: ${label}`, () => {
    it('supports one active business company and preserves archived request history', async () => {
      const { firms, requests } = await setup()
      const { context } = await seed(firms)
      await expect(firms.createCompany(context, 'Before configuration')).rejects.toBeInstanceOf(CompanyConflictError)
      await firms.setAccountType(context, 'business')
      const company = await firms.createCompany(context, 'Business')
      expect(await firms.activeClientMembership(context.firmId, company.id, context.userId)).toMatchObject({ role: 'owner' })
      const scope = { ...context, clientId: company.id, requireOwner: true as const }
      const record = await requests.create(scope, 'Preserve')
      await expect(firms.createCompany(context, 'Second')).rejects.toBeInstanceOf(CompanyConflictError)
      const archived = await firms.changeCompany(context, company.id, 1, { archive: true })
      expect(archived).toMatchObject({ id: company.id, archived: true, version: 2 })
      expect(await requests.get(scope, record.request.id)).toEqual(record)
      expect(await requests.list(scope)).toEqual([record.request])
      await expect(requests.create(scope, 'Blocked')).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(requests.change(scope, record.request.id, 1, { kind: 'status-changed', status: 'Sent' })).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(requests.change(scope, record.request.id, 1, { kind: 'message-added', message: 'Blocked', documentIds: [] })).rejects.toBeInstanceOf(CompanyAccessError)
      expect(await requests.get(scope, record.request.id)).toEqual(record)
      await expect(firms.createCompany(context, ' Business ')).rejects.toBeInstanceOf(CompanyConflictError)
      const replacement = await firms.createCompany(context, 'Replacement')
      expect(replacement.id).not.toBe(company.id)
      expect((await firms.listCompanies(context)).companies).toHaveLength(2)
      await expect(firms.setAccountType(context, 'bookkeeper')).rejects.toBeInstanceOf(CompanyConflictError)
    })
    it('supports bookkeepers, ownership grants, duplicate prevention and revocation', async () => {
      const { firms } = await setup()
      const { context, other } = await seed(firms)
      await firms.setAccountType(context, 'bookkeeper')
      const first = await firms.createCompany(context, 'Acme')
      const second = await firms.createCompany(context, 'Other')
      const unassigned = await firms.createClient(context.firmId, 'Unassigned')
      const foreign = await firms.createClient(other.id, 'Foreign')
      expect((await firms.listCompanies(context)).companies.map((item) => item.id).sort()).toEqual([first.id, second.id].sort())
      await expect(firms.getCompany(context, unassigned.id)).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(firms.getCompany(context, foreign.id)).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(firms.getCompany({ ...context, firmId: other.id }, first.id)).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(firms.createCompany(context, '  aCMe ')).rejects.toBeInstanceOf(CompanyConflictError)
      await expect(firms.changeCompany(context, second.id, 1, { name: ' ACME ' })).rejects.toBeInstanceOf(CompanyConflictError)
      expect(await firms.changeCompany(context, first.id, 1, { name: 'Renamed' })).toMatchObject({ id: first.id, name: 'Renamed', version: 2 })
      await expect(firms.changeCompany(context, first.id, 1, { archive: true })).rejects.toBeInstanceOf(CompanyConflictError)
      await firms.setClientMemberStatus(context.firmId, first.id, context.userId, 'revoked')
      await expect(firms.getCompany(context, first.id)).rejects.toBeInstanceOf(CompanyAccessError)
      expect((await firms.listCompanies(context)).companies.map((item) => item.id)).toEqual([second.id])
      await firms.setFirmMemberStatus(context.firmId, context.userId, 'revoked')
      await expect(firms.listCompanies(context)).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(firms.createCompany(context, 'No')).rejects.toBeInstanceOf(CompanyAccessError)
    })
    it('serializes competing creations and versioned updates', async () => {
      const { firms } = await setup()
      const { context } = await seed(firms)
      await firms.setAccountType(context, 'business')
      const attempts = await Promise.allSettled([firms.createCompany(context, 'One'), firms.createCompany(context, 'Two')])
      expect(attempts.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
      expect(attempts.filter((item) => item.status === 'rejected')).toHaveLength(1)
      const company = (await firms.listCompanies(context)).companies[0]
      const updates = await Promise.allSettled([
        firms.changeCompany(context, company.id, 1, { name: 'New One' }),
        firms.changeCompany(context, company.id, 1, { name: 'New Two' }),
      ])
      expect(updates.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
      expect(updates.filter((item) => item.status === 'rejected')).toHaveLength(1)
      expect((await firms.getCompany(context, company.id)).version).toBe(2)
    })
    it('refuses business configuration when existing companies exceed the active limit', async () => {
      const { firms } = await setup()
      const { context } = await seed(firms)
      await firms.createClient(context.firmId, 'Existing one')
      await firms.createClient(context.firmId, 'Existing two')
      await expect(firms.setAccountType(context, 'business')).rejects.toBeInstanceOf(CompanyConflictError)
      expect((await firms.listCompanies(context)).accountType).toBeNull()
      expect(await firms.setAccountType(context, 'bookkeeper')).toBe('bookkeeper')
    })
  })
}
contract('memory', memory, false)
contract('postgres', postgres, !database.ok)

describe.skipIf(!database.ok)('PostgreSQL company management constraints', () => {
  it('upgrades 006 without changing company ownership, grants or request history', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url })
    const firms = new PostgresFirmStore(schema.url)
    const requests = new PostgresFirmClientRequestStore(schema.url)
    active.push({ schema, pool, firms, requests })
    await runMigrations(pool, migrations.slice(0, 6))
    const { context } = await seed(firms)
    const client = await firms.createClient(context.firmId, 'Existing')
    await firms.addClientMember(context.firmId, client.id, context.userId)
    const requestId = randomUUID()
    await pool.query("INSERT INTO firm_client_requests(id,firm_id,client_id,question,status,version) VALUES($1,$2,$3,'Existing question','Draft',1)", [requestId, context.firmId, client.id])
    const before = (await pool.query('SELECT * FROM firm_client_requests')).rows
    const grantBefore = (await pool.query('SELECT * FROM client_memberships')).rows
    const history = (await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows
    expect(await runMigrations(pool)).toEqual([7, 8, 9, 10, 11, 12])
    expect((await pool.query('SELECT * FROM firm_client_requests')).rows).toEqual(before)
    expect((await pool.query('SELECT * FROM client_memberships')).rows).toEqual(grantBefore)
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version<=6 ORDER BY version')).rows).toEqual(history)
    expect(await firms.getCompany(context, client.id)).toMatchObject({ id: client.id, firmId: context.firmId, archived: false, version: 1 })
    expect((await firms.listCompanies(context)).accountType).toBeNull()
    expect((await requests.get({ ...context, clientId: client.id }, requestId))?.request.question).toBe('Existing question')
    expect(await runMigrations(pool)).toEqual([])
  })
  it('waits for an archive to commit before denying a request write', async () => {
    const { firms, requests } = await postgres()
    const { schema, pool } = active[active.length - 1]
    const { context } = await seed(firms)
    await firms.setAccountType(context, 'business')
    const company = await firms.createCompany(context, 'Business')
    const scope = { ...context, clientId: company.id }
    const existing = await requests.create(scope, 'Existing')
    const url = new URL(schema.url)
    const applicationName = `ledgerops_archive_${randomUUID()}`
    url.searchParams.set('application_name', applicationName)
    const writer = new PostgresFirmClientRequestStore(url.toString())
    const blocker = await pool.connect()
    let pending: Promise<unknown> | undefined
    try {
      await blocker.query('BEGIN')
      await blocker.query('UPDATE firm_clients SET archived=true,version=version+1 WHERE id=$1', [company.id])
      pending = writer.create(scope, 'Must not be written').then(() => 'unexpected success', (error: unknown) => error)
      let waiting = false
      for (let i = 0; i < 100; i++) {
        const probe = await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [applicationName])
        if (probe.rowCount) { waiting = true; break }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(waiting).toBe(true)
      await blocker.query('COMMIT')
      expect(await pending).toBeInstanceOf(CompanyAccessError)
      pending = undefined
      expect((await requests.get(scope, existing.request.id))?.request.id).toBe(existing.request.id)
      expect(await requests.list(scope)).toHaveLength(1)
    } finally {
      await blocker.query('ROLLBACK')
      if (pending) await pending
      blocker.release()
      await writer.close()
    }
  })
  it('enforces company ownership, normalized names and business limits at the database boundary', async () => {
    const { firms } = await postgres()
    const { pool } = active[active.length - 1]
    const { context, other } = await seed(firms)
    await firms.setAccountType(context, 'business')
    const first = await firms.createCompany(context, 'Acme')
    await expect(pool.query('UPDATE firm_clients SET firm_id=$1 WHERE id=$2', [other.id, first.id])).rejects.toMatchObject({ code: '23514' })
    await expect(pool.query('UPDATE firm_clients SET id=$1 WHERE id=$2', [randomUUID(), first.id])).rejects.toMatchObject({ code: '23514' })
    await expect(pool.query("INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,'Other')", [randomUUID(), context.firmId])).rejects.toMatchObject({ code: '23514' })
    await firms.changeCompany(context, first.id, 1, { archive: true })
    await expect(pool.query("INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,'  acme ')", [randomUUID(), context.firmId])).rejects.toMatchObject({ code: '23505' })
    await expect(pool.query("UPDATE firms SET account_type='bookkeeper' WHERE id=$1", [context.firmId])).rejects.toMatchObject({ code: '23514' })
    expect(await firms.getCompany(context, first.id)).toMatchObject({ archived: true })
  })
  it('rolls back company creation when its owner grant fails', async () => {
    const { firms } = await postgres()
    const { pool } = active[active.length - 1]
    const { context } = await seed(firms)
    await firms.setAccountType(context, 'bookkeeper')
    await pool.query("CREATE FUNCTION fail_company_grant() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'grant failed'; END; $$")
    await pool.query('CREATE TRIGGER fail_company_grant BEFORE INSERT ON client_memberships FOR EACH ROW EXECUTE FUNCTION fail_company_grant()')
    await expect(firms.createCompany(context, 'Rollback')).rejects.toThrow('grant failed')
    expect((await pool.query('SELECT count(*)::int AS n FROM firm_clients')).rows[0].n).toBe(0)
  })
  it('rolls back migration 007 on pre-existing duplicate names', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url })
    const firms = new PostgresFirmStore(schema.url)
    const requests = new PostgresFirmClientRequestStore(schema.url)
    active.push({ schema, pool, firms, requests })
    await runMigrations(pool, migrations.slice(0, 6))
    const firm = await firms.createFirm('Firm')
    await firms.createClient(firm.id, 'Acme')
    await firms.createClient(firm.id, ' acme ')
    await expect(runMigrations(pool)).rejects.toMatchObject({ code: '23505' })
    expect((await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='firms' AND column_name='account_type'")).rows[0].n).toBe(0)
    expect((await pool.query('SELECT count(*)::int AS n FROM firm_clients')).rows[0].n).toBe(2)
    expect((await pool.query('SELECT max(version)::int AS n FROM ledgerops_schema_migrations')).rows[0].n).toBe(6)
  })
})

describe('company management API', () => {
  it('requires real owner authentication and CSRF and scopes all company operations', async () => {
    const { firms, requests } = await memory()
    const { context, other } = await seed(firms)
    const app = createApp({
      config: { production: false, appOrigin: 'http://localhost:5173', corsOrigins: new Set(['http://localhost:5173']), allowedEmails: new Set(['owner@example.com']), sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent', devBypassAuth: true },
      quickbooks: {} as QuickBooksGateway, firmStore: firms, companyManagementStore: firms, firmClientRequestStore: requests, sessionStore: new session.MemoryStore(),
      authProvider: {
        beginLogin: async () => ({ url: 'https://issuer.example', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
        completeLogin: async () => ({ issuer: 'https://issuer.example', subject: 'owner', email: 'owner@example.com', emailVerified: true }),
      },
    })
    const agent = request.agent(app)
    const bypass = await agent.get('/api/auth/session')
    expect(bypass.body.devBypass).toBe(true)
    expect((await agent.get('/api/companies')).status).toBe(401)
    await agent.get('/api/auth/login')
    await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })
    const token = (await agent.get('/api/auth/session')).body.csrfToken as string
    expect((await agent.put('/api/companies/account-type').send({ accountType: 'business' })).status).toBe(403)
    expect((await agent.put('/api/companies/account-type').set('X-CSRF-Token', token).set('Origin', 'https://evil.example').send({ accountType: 'business' })).status).toBe(403)
    expect((await agent.put('/api/companies/account-type').set('X-CSRF-Token', token).send({ accountType: 'business' })).status).toBe(200)
    expect((await agent.post('/api/companies').set('X-CSRF-Token', token).send({ name: 'Spoof', firmId: other.id })).status).toBe(400)
    const created = await agent.post('/api/companies').set('X-CSRF-Token', token).send({ name: 'Business' })
    expect(created.status).toBe(201)
    const company = created.body.company
    expect(company.firmId).toBe(context.firmId)
    expect((await agent.get('/api/companies')).body.companies).toHaveLength(1)
    expect((await agent.get(`/api/companies/${company.id}`)).status).toBe(200)
    expect((await agent.get(`/api/companies/${randomUUID()}`)).status).toBe(403)
    expect((await agent.patch(`/api/companies/${company.id}`).set('X-CSRF-Token', token).send({ name: 'New', expectedVersion: 1 })).body.company.version).toBe(2)
    expect((await agent.post(`/api/companies/${company.id}/archive`).set('X-CSRF-Token', token).send({ expectedVersion: 1 })).status).toBe(409)
    expect((await agent.post(`/api/companies/${company.id}/archive`).set('X-CSRF-Token', token).send({ expectedVersion: 2 })).body.company.archived).toBe(true)
    await firms.setFirmMemberStatus(context.firmId, context.userId, 'revoked')
    expect((await agent.get('/api/companies')).status).toBe(401)
  })
})
