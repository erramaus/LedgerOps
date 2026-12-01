import { randomUUID } from 'node:crypto'
import express from 'express'
import session from 'express-session'
import pg from 'pg'
import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type QuickBooksGateway } from './app.js'
import { MemoryFirmStore, PostgresFirmStore } from './firmStore.js'
import { MemoryFirmClientRequestStore, PostgresFirmClientRequestStore } from './firmClientRequestStore.js'
import { createFirmClientRequestRouter } from './firmClientRequests.js'
import { runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const origin = 'http://localhost:5173'
const issuer = 'https://idp.example'
const identity = { issuer, subject: 'owner', email: 'owner@example.com', emailVerified: true }
const config = {
  production: false, appOrigin: origin, corsOrigins: new Set([origin]), allowedEmails: new Set([identity.email]),
  sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent', devBypassAuth: true,
}

async function setup() {
  const firms = new MemoryFirmStore()
  const firm = await firms.createFirm('First firm')
  const otherFirm = await firms.createFirm('Other firm')
  const owner = await firms.createUser(issuer, identity.subject)
  await firms.addFirmMember(firm.id, owner.id, 'owner')
  const company = await firms.createClient(firm.id, 'Company')
  const unassigned = await firms.createClient(firm.id, 'Unassigned')
  const otherCompany = await firms.createClient(otherFirm.id, 'Other firm company')
  await firms.addClientMember(firm.id, company.id, owner.id)
  const store = new MemoryFirmClientRequestStore(firms)
  const app = createApp({
    config, quickbooks: {} as QuickBooksGateway, firmStore: firms, firmClientRequestStore: store,
    sessionStore: new session.MemoryStore(),
    authProvider: {
      beginLogin: async () => ({ url: 'https://idp.example/authorize', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
      completeLogin: async () => identity,
    },
  })
  const agent = request.agent(app)
  const root = `/api/company-requests/${company.id}/requests`
  const login = async () => {
    await agent.get('/api/auth/login')
    expect((await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })).headers.location).toBe(`${origin}/`)
    return (await agent.get('/api/auth/session')).body.csrfToken as string
  }
  return { app, agent, firms, firm, owner, company, otherCompany, unassigned, store, root, login }
}

describe('authenticated firm-owned company requests API', () => {
  it('keeps anonymous and local demo bypass sessions out, and enforces CSRF', async () => {
    const h = await setup()
    const bypassSession = await h.agent.get('/api/auth/session')
    expect(bypassSession.body.devBypass).toBe(true)
    expect((await h.agent.get(h.root)).status).toBe(401)
    expect((await h.agent.post(h.root).set('X-CSRF-Token', bypassSession.body.csrfToken).send({ question: 'x' })).status).toBe(401)
    const token = await h.login()
    expect((await h.agent.post(h.root).send({ question: 'x' })).status).toBe(403)
    expect((await h.agent.post(h.root).set('X-CSRF-Token', token).set('Origin', 'https://evil.example').send({ question: 'x' })).status).toBe(403)
    expect((await h.agent.get(h.root)).status).toBe(200)
  })

  const database = decideFromEnvironment()
  const databases: Array<{ schema: IsolatedSchema; pool: pg.Pool; firms: PostgresFirmStore; requests: PostgresFirmClientRequestStore }> = []
  afterEach(async () => {
    for (const item of databases.splice(0)) {
      await item.requests.close()
      await item.firms.close()
      await item.pool.end()
      await item.schema.cleanup()
    }
  })

  describe.skipIf(!database.ok)('PostgreSQL authenticated company requests API', () => {
    it('binds a real session to transactional company access and concurrent updates', async () => {
      if (!database.ok) throw new Error('A safe test database is required.')
      const schema = await createIsolatedSchema(database.url)
      const pool = new pg.Pool({ connectionString: schema.url })
      const firms = new PostgresFirmStore(schema.url)
      const requests = new PostgresFirmClientRequestStore(schema.url)
      databases.push({ schema, pool, firms, requests })
      await runMigrations(pool)
      const firm = await firms.createFirm('First')
      const otherFirm = await firms.createFirm('Other')
      const user = await firms.createUser(issuer, identity.subject)
      const company = await firms.createClient(firm.id, 'Company')
      const unassigned = await firms.createClient(firm.id, 'Unassigned')
      const assigned = await firms.createClient(firm.id, 'Assigned')
      const foreign = await firms.createClient(otherFirm.id, 'Foreign')
      const foreignOwner = await firms.createUser(issuer, 'foreign-owner')
      await firms.addFirmMember(otherFirm.id, foreignOwner.id, 'owner')
      await firms.addClientMember(otherFirm.id, foreign.id, foreignOwner.id)
      const foreignRequest = await requests.create({ firmId: otherFirm.id, clientId: foreign.id, userId: foreignOwner.id }, 'Foreign')
      await firms.addFirmMember(firm.id, user.id, 'owner')
      await firms.addClientMember(firm.id, company.id, user.id)
      await firms.addClientMember(firm.id, assigned.id, user.id)
      const app = createApp({
        config, quickbooks: {} as QuickBooksGateway, firmStore: firms, firmClientRequestStore: requests, sessionStore: new session.MemoryStore(),
        authProvider: {
          beginLogin: async () => ({ url: 'https://idp.example/authorize', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
          completeLogin: async () => identity,
        },
      })
      const agent = request.agent(app)
      const root = `/api/company-requests/${company.id}/requests`
      expect((await agent.get(root)).status).toBe(401)
      const bypass = await agent.get('/api/auth/session')
      expect(bypass.body.devBypass).toBe(true)
      expect((await agent.post(root).set('X-CSRF-Token', bypass.body.csrfToken).send({ question: 'No' })).status).toBe(401)
      await agent.get('/api/auth/login')
      expect((await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })).headers.location).toBe(`${origin}/`)
      const token = (await agent.get('/api/auth/session')).body.csrfToken as string
      expect((await agent.post(root).send({ question: 'No token' })).status).toBe(403)
      expect((await agent.post(root).set('X-CSRF-Token', token).set('Origin', 'https://evil.example').send({ question: 'Bad origin' })).status).toBe(403)
      const created = await agent.post(root).set('X-CSRF-Token', token).send({ question: 'Q' })
      expect(created.status).toBe(201)
      expect(created.body.request).toMatchObject({ firmId: firm.id, clientId: company.id, version: 1 })
      expect((await agent.get(`/api/company-requests/${foreign.id}/requests`)).status).toBe(403)
      expect((await agent.get(`/api/company-requests/${unassigned.id}/requests`)).status).toBe(403)
      const base = `${root}/${created.body.request.id}`
      expect((await agent.get(root)).body.requests).toHaveLength(1)
      expect((await agent.get(base)).body.request.id).toBe(created.body.request.id)
      expect((await agent.get(`/api/company-requests/${assigned.id}/requests/${created.body.request.id}`)).status).toBe(404)
      expect((await agent.get(`${root}/${foreignRequest.request.id}`)).status).toBe(404)
      expect((await agent.post(`${root}/${foreignRequest.request.id}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 1, message: 'No' })).status).toBe(409)
      expect((await agent.get(`${root}/${randomUUID()}`)).status).toBe(404)
      expect((await agent.patch(`${root}/${randomUUID()}/status`).set('X-CSRF-Token', token).send({ expectedVersion: 1, status: 'Sent' })).status).toBe(409)
      const updates = await Promise.all(['Sent', 'Needs Follow-Up'].map((status) =>
        agent.patch(`${base}/status`).set('X-CSRF-Token', token).send({ expectedVersion: 1, status })))
      expect(updates.map((item) => item.status).sort()).toEqual([200, 409])
      expect((await agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 1, message: 'Stale' })).status).toBe(409)
      const message = await agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 2, message: 'Hello' })
      expect(message.status).toBe(200)
      expect(message.body.messages[0]).toMatchObject({ actorId: user.id, message: 'Hello' })
      expect(message.body.request.version).toBe(3)
      expect((await agent.get(`${base}/activity`)).body.activity.map((item: { kind: string }) => item.kind)).toEqual(['created', 'status-changed', 'message-added'])
      await firms.setClientMemberStatus(firm.id, company.id, user.id, 'revoked')
      expect((await agent.get(base)).status).toBe(403)
      expect((await agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 3, message: 'No' })).status).toBe(403)
      await firms.setFirmMemberStatus(firm.id, user.id, 'revoked')
      expect((await agent.get(base)).status).toBe(401)
    })

    it('rolls back API writes when activity insertion fails', async () => {
      if (!database.ok) throw new Error('A safe test database is required.')
      const schema = await createIsolatedSchema(database.url)
      const pool = new pg.Pool({ connectionString: schema.url })
      const firms = new PostgresFirmStore(schema.url)
      const requests = new PostgresFirmClientRequestStore(schema.url)
      databases.push({ schema, pool, firms, requests })
      await runMigrations(pool)
      const firm = await firms.createFirm('Firm')
      const user = await firms.createUser(issuer, identity.subject)
      const company = await firms.createClient(firm.id, 'Company')
      await firms.addFirmMember(firm.id, user.id, 'owner')
      await firms.addClientMember(firm.id, company.id, user.id)
      const app = createApp({
        config, quickbooks: {} as QuickBooksGateway, firmStore: firms, firmClientRequestStore: requests, sessionStore: new session.MemoryStore(),
        authProvider: {
          beginLogin: async () => ({ url: 'https://idp.example/authorize', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
          completeLogin: async () => identity,
        },
      })
      const agent = request.agent(app)
      await agent.get('/api/auth/login')
      expect((await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })).headers.location).toBe(`${origin}/`)
      const token = (await agent.get('/api/auth/session')).body.csrfToken as string
      const root = `/api/company-requests/${company.id}/requests`
      const created = await agent.post(root).set('X-CSRF-Token', token).send({ question: 'Q' })
      expect(created.status).toBe(201)
      const base = `${root}/${created.body.request.id}`
      await pool.query("CREATE FUNCTION fail_api_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'history rejected'; END; $$")
      await pool.query('CREATE TRIGGER fail_api_history BEFORE INSERT ON firm_request_activity FOR EACH ROW EXECUTE FUNCTION fail_api_history()')
      expect((await agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 1, message: 'Rollback' })).status).toBe(500)
      expect((await agent.post(root).set('X-CSRF-Token', token).send({ question: 'Rollback creation' })).status).toBe(500)
      const details = await agent.get(base)
      expect(details.body.request.version).toBe(1)
      expect(details.body.messages).toEqual([])
      expect(details.body.activity).toHaveLength(1)
      expect((await agent.get(root)).body.requests).toHaveLength(1)
    })

    it('rechecks the owner role inside the transaction after the session check', async () => {
      if (!database.ok) throw new Error('A safe test database is required.')
      const schema = await createIsolatedSchema(database.url)
      const pool = new pg.Pool({ connectionString: schema.url })
      const firms = new PostgresFirmStore(schema.url)
      const requests = new PostgresFirmClientRequestStore(schema.url)
      databases.push({ schema, pool, firms, requests })
      await runMigrations(pool)
      const firm = await firms.createFirm('Firm')
      const user = await firms.createUser(issuer, identity.subject)
      const company = await firms.createClient(firm.id, 'Company')
      await firms.addFirmMember(firm.id, user.id, 'owner')
      await firms.addClientMember(firm.id, company.id, user.id)
      let downgrade = false
      const app = createApp({
        config, quickbooks: {} as QuickBooksGateway, firmClientRequestStore: requests, sessionStore: new session.MemoryStore(),
        firmStore: { activeFirmMemberships: async (issuerValue, subject) => {
          const memberships = await firms.activeFirmMemberships(issuerValue, subject)
          if (downgrade) await pool.query("UPDATE firm_memberships SET role='bookkeeper' WHERE firm_id=$1 AND user_id=$2", [firm.id, user.id])
          return memberships
        } },
        authProvider: {
          beginLogin: async () => ({ url: 'https://idp.example/authorize', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
          completeLogin: async () => identity,
        },
      })
      const agent = request.agent(app)
      await agent.get('/api/auth/login')
      await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })
      const token = (await agent.get('/api/auth/session')).body.csrfToken as string
      downgrade = true
      expect((await agent.post(`/api/company-requests/${company.id}/requests`).set('X-CSRF-Token', token).send({ question: 'Denied' })).status).toBe(403)
      expect((await pool.query('SELECT count(*)::int AS n FROM firm_client_requests')).rows[0].n).toBe(0)
    })
  })

  it('supports authorized lifecycle, activity, and server-owned identity', async () => {
    const h = await setup()
    const token = await h.login()
    const created = await h.agent.post(h.root).set('X-CSRF-Token', token).send({ question: ' Please respond ' })
    expect(created.status).toBe(201)
    const record = created.body.request
    expect(record).toMatchObject({ firmId: h.firm.id, clientId: h.company.id, question: 'Please respond', status: 'Draft', version: 1 })
    expect((await h.agent.get(h.root)).body.requests).toHaveLength(1)
    expect((await h.agent.get(`${h.root}/${record.id}`)).body.request.id).toBe(record.id)
    const changed = await h.agent.patch(`${h.root}/${record.id}/status`).set('X-CSRF-Token', token).send({ expectedVersion: 1, status: 'Sent' })
    expect(changed.body.request).toMatchObject({ status: 'Sent', version: 2 })
    const message = await h.agent.post(`${h.root}/${record.id}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 2, message: 'Hello' })
    expect(message.body.messages[0]).toMatchObject({ message: 'Hello', actorId: h.owner.id, documentIds: [] })
    const activity = await h.agent.get(`${h.root}/${record.id}/activity`)
    expect(activity.body.activity.map((item: { kind: string }) => item.kind)).toEqual(['created', 'status-changed', 'message-added'])
    expect((await h.agent.post(h.root).set('X-CSRF-Token', token).send({ question: 'Spoof', firmId: randomUUID(), userId: randomUUID() })).status).toBe(400)
    expect((await h.agent.patch(`${h.root}/${record.id}/status`).set('X-CSRF-Token', token).send({ expectedVersion: 3, status: 'Completed' })).status).toBe(400)
  })

  it('rejects wrong companies, guessed IDs, indirect document IDs, and revoked grants', async () => {
    const h = await setup()
    const token = await h.login()
    const created = await h.agent.post(h.root).set('X-CSRF-Token', token).send({ question: 'Q' })
    const id = created.body.request.id as string
    for (const company of [h.unassigned.id, h.otherCompany.id, randomUUID()]) {
      expect((await h.agent.get(`/api/company-requests/${company}/requests`)).status).toBe(403)
      expect((await h.agent.get(`/api/company-requests/${company}/requests/${id}`)).status).toBe(403)
      expect((await h.agent.post(`/api/company-requests/${company}/requests`).set('X-CSRF-Token', token).send({ question: 'Q' })).status).toBe(403)
    }
    const second = await h.firms.createClient(h.firm.id, 'Assigned second company')
    await h.firms.addClientMember(h.firm.id, second.id, h.owner.id)
    expect((await h.agent.get(`/api/company-requests/${second.id}/requests/${id}`)).status).toBe(404)
    const foreignUser = await h.firms.createUser(issuer, 'foreign-owner')
    await h.firms.addFirmMember(h.otherCompany.firmId, foreignUser.id, 'owner')
    await h.firms.addClientMember(h.otherCompany.firmId, h.otherCompany.id, foreignUser.id)
    const foreignRequest = await h.store.create({ firmId: h.otherCompany.firmId, clientId: h.otherCompany.id, userId: foreignUser.id }, 'Foreign')
    expect((await h.agent.get(`${h.root}/${foreignRequest.request.id}`)).status).toBe(404)
    expect((await h.agent.get(`${h.root}/${foreignRequest.request.id}/activity`)).status).toBe(404)
    expect((await h.agent.post(`${h.root}/${foreignRequest.request.id}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 1, message: 'No' })).status).toBe(409)
    expect((await h.agent.get(`${h.root}/${randomUUID()}/activity`)).status).toBe(404)
    expect((await h.agent.patch(`${h.root}/${randomUUID()}/status`).set('X-CSRF-Token', token).send({ expectedVersion: 1, status: 'Sent' })).status).toBe(409)
    expect((await h.agent.post(`${h.root}/${id}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 1, message: 'Q', documentIds: [randomUUID()] })).status).toBe(409)
    await h.firms.setClientMemberStatus(h.firm.id, h.company.id, h.owner.id, 'revoked')
    expect((await h.agent.get(h.root)).status).toBe(403)
    expect((await h.agent.patch(`${h.root}/${id}/status`).set('X-CSRF-Token', token).send({ expectedVersion: 1, status: 'Sent' })).status).toBe(403)
    await h.firms.setFirmMemberStatus(h.firm.id, h.owner.id, 'revoked')
    expect((await h.agent.get(h.root)).status).toBe(401)
  })

  it('rejects stale versions and allows only one concurrent update', async () => {
    const h = await setup()
    const token = await h.login()
    const created = await h.agent.post(h.root).set('X-CSRF-Token', token).send({ question: 'Q' })
    const base = `${h.root}/${created.body.request.id}`
    const updates = await Promise.all(['Sent', 'Needs Follow-Up'].map((status) =>
      h.agent.patch(`${base}/status`).set('X-CSRF-Token', token).send({ expectedVersion: 1, status })))
    expect(updates.map((item) => item.status).sort()).toEqual([200, 409])
    expect((await h.agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 1, message: 'Old' })).status).toBe(409)
    expect((await h.agent.get(`${base}/activity`)).body.activity).toHaveLength(2)
  })

  it('rejects invalid IDs, versions, payloads and server-owned fields', async () => {
    const h = await setup()
    const token = await h.login()
    const created = await h.agent.post(h.root).set('X-CSRF-Token', token).send({ question: 'Q' })
    const base = `${h.root}/${created.body.request.id}`
    expect((await h.agent.get('/api/company-requests/not-a-uuid/requests')).status).toBe(400)
    expect((await h.agent.get(`${h.root}/invalid`)).status).toBe(400)
    for (const body of [{}, { question: '  ' }, { question: 'x'.repeat(4001) }, { question: 'Q', clientId: h.company.id }]) {
      expect((await h.agent.post(h.root).set('X-CSRF-Token', token).send(body)).status).toBe(400)
    }
    for (const body of [
      { expectedVersion: 0, status: 'Sent' }, { expectedVersion: 1.1, status: 'Sent' },
      { expectedVersion: 2147483647, status: 'Sent' }, { expectedVersion: 1, status: 'Unknown' },
      { expectedVersion: 1, status: 'Sent', actorId: h.owner.id },
    ]) {
      expect((await h.agent.patch(`${base}/status`).set('X-CSRF-Token', token).send(body)).status).toBe(400)
    }
    for (const body of [
      { expectedVersion: 1, message: '' }, { expectedVersion: 1, message: 'Q', documentIds: ['invalid'] },
      { expectedVersion: 1, message: 'Q', documentIds: [h.company.id, h.company.id] },
      { expectedVersion: 1, message: 'Q', actorId: h.owner.id },
    ]) {
      expect((await h.agent.post(`${base}/messages`).set('X-CSRF-Token', token).send(body)).status).toBe(400)
    }
    expect((await h.agent.get(base)).body.request.version).toBe(1)
  })

  it('fails closed if storage is unavailable or the session becomes ambiguous', async () => {
    const h = await setup()
    await h.login()
    await h.firms.addFirmMember(h.otherCompany.firmId, h.owner.id, 'owner')
    expect((await h.agent.get(h.root)).status).toBe(401)
    const noStore = createApp({
      config, quickbooks: {} as QuickBooksGateway, firmStore: h.firms, sessionStore: new session.MemoryStore(),
      authProvider: {
        beginLogin: async () => ({ url: 'https://idp.example/authorize', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
        completeLogin: async () => identity,
      },
    })
    await h.firms.setFirmMemberStatus(h.otherCompany.firmId, h.owner.id, 'revoked')
    const agent = request.agent(noStore)
    await agent.get('/api/auth/login')
    await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })
    expect((await agent.get(h.root)).status).toBe(503)
  })

  it('rejects a non-owner even if a router is given a formerly owner-bound session', async () => {
    const h = await setup()
    const viewer = await h.firms.createUser(issuer, 'viewer')
    await h.firms.addFirmMember(h.firm.id, viewer.id, 'client_viewer')
    await h.firms.addClientMember(h.firm.id, h.company.id, viewer.id)
    const created = await h.store.create({ firmId: h.firm.id, clientId: h.company.id, userId: h.owner.id }, 'Visible')
    const app = express()
    app.use(express.json())
    app.use(session({ secret: 'x'.repeat(48), resave: false, saveUninitialized: false }))
    app.use((req, _res, next) => {
      req.session.user = { sub: 'viewer', email: 'viewer@example.com' }
      req.session.ownerIdentity = { issuer, firmId: h.firm.id, userId: viewer.id }
      next()
    })
    app.use('/api/company-requests', createFirmClientRequestRouter(h.store))
    expect((await request(app).get(h.root)).status).toBe(403)
    expect((await request(app).get(`${h.root}/${created.request.id}/activity`)).status).toBe(403)
    expect((await request(app).post(h.root).send({ question: 'No' })).status).toBe(403)
    expect((await request(app).patch(`${h.root}/${created.request.id}/status`).send({ expectedVersion: 1, status: 'Sent' })).status).toBe(403)
    expect((await request(app).post(`${h.root}/${created.request.id}/messages`).send({ expectedVersion: 1, message: 'No' })).status).toBe(403)
  })
})
