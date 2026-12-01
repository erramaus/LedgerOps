import pg from 'pg'
import session from 'express-session'
import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type QuickBooksGateway } from './app.js'
import { PostgresClientRequestStore, type RequestInput } from './clientRequestStore.js'
import { PostgresAutomationRuleStore } from './automationRuleStore.js'
import type { AppConfig } from './config.js'
import { migrations, runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
const active: Array<{ schema: IsolatedSchema; pool: pg.Pool; stores: PostgresClientRequestStore[] }> = []
const input: RequestInput = { requestType: 'Missing Receipt', question: 'Receipt please', priority: 'High' }
afterEach(async () => {
  for (const item of active.splice(0)) {
    for (const store of item.stores) await store.close()
    await item.pool.end()
    await item.schema.cleanup()
  }
})

describe.skipIf(!database.ok)('PostgreSQL client request storage', () => {
  it('upgrades 003 without changing existing records and persists scoped request history', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const stores: PostgresClientRequestStore[] = []
    active.push({ schema, pool, stores })
    expect(await runMigrations(pool, migrations.slice(0, 3))).toEqual([1, 2, 3])
    await pool.query(`INSERT INTO demo_entries (id,client_id,status,version,created_at,data) VALUES ('before-004','abc-plumbing','posted',1,now(),'{"id":"before-004"}')`)
    const automation = new PostgresAutomationRuleStore(schema.url)
    try { await automation.seedDemo() } finally { await automation.close() }
    const automationBefore = (await pool.query('SELECT * FROM automation_rules ORDER BY id')).rows
    const activityBefore = (await pool.query('SELECT * FROM automation_rule_activity ORDER BY id')).rows
    const historyBefore = (await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows
    expect(await runMigrations(pool, migrations.slice(0, 4))).toEqual([4])
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version <= 3 ORDER BY version')).rows).toEqual(historyBefore)
    expect((await pool.query("SELECT id FROM demo_entries WHERE id='before-004'")).rows).toEqual([{ id: 'before-004' }])
    expect((await pool.query('SELECT * FROM automation_rules ORDER BY id')).rows).toEqual(automationBefore)
    expect((await pool.query('SELECT * FROM automation_rule_activity ORDER BY id')).rows).toEqual(activityBefore)
    const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
    const first = new PostgresClientRequestStore(schema.url)
    stores.push(first)
    const created = await first.create(scope, input, 'Draft', { actor: 'Bookkeeper' })
    const id = created.request.id
    const message = await first.change(scope, id, 1, { kind: 'message-added', sender: 'Simulated Client', message: 'Here it is' }, {})
    expect(message?.request.version).toBe(2)
    const document = await first.change(scope, id, 2, { kind: 'document-added', document: { name: 'Receipt metadata', type: 'Receipt' } }, {})
    expect(document?.request.version).toBe(3)
    const race = await Promise.all([
      first.change(scope, id, 3, { kind: 'status-changed', status: 'Completed' }, {}),
      first.change(scope, id, 3, { kind: 'status-changed', status: 'Needs Follow-Up' }, {}),
    ])
    expect(race.filter(Boolean)).toHaveLength(1)
    const reopened = new PostgresClientRequestStore(schema.url)
    stores.push(reopened)
    const persisted = await reopened.get(scope, id)
    expect(persisted?.request.version).toBe(4)
    expect(persisted?.messages).toHaveLength(1)
    expect(persisted?.documents).toHaveLength(1)
    expect(persisted?.activity).toHaveLength(4)
    const standalone = await first.saveDocument(scope, { name: 'Statement', type: 'Bank Statement' }, {})
    expect(standalone).not.toBeNull()
    const updated = await first.saveDocument(scope, { name: 'Statement', type: 'Bank Statement', reviewStatus: 'Approved' }, {}, { id: standalone!.id, version: 1 })
    expect(updated?.version).toBe(2)
    expect(await first.saveDocument(scope, { name: 'Statement', type: 'Bank Statement' }, {}, { id: standalone!.id, version: 1 })).toBeNull()
    expect((await reopened.listDocuments(scope))[0]).toMatchObject({ id: standalone!.id, version: 2, reviewStatus: 'Approved' })
    expect(await reopened.documentHistory(scope, standalone!.id)).toHaveLength(2)
    expect(await reopened.documentHistory({ source: 'demo', clientId: 'green-leaf-landscaping' }, standalone!.id)).toBeNull()
    expect(await reopened.get({ source: 'demo', clientId: 'green-leaf-landscaping' }, id)).toBeNull()
    expect(await reopened.get({ source: 'quickbooks', clientId: 'quickbooks-sandbox' }, id)).toBeNull()
    const before = (await pool.query('SELECT * FROM client_request_activity ORDER BY request_version')).rows
    await expect(pool.query('UPDATE client_request_activity SET kind=kind')).rejects.toThrow(/append-only/)
    await expect(pool.query('DELETE FROM client_request_activity')).rejects.toThrow(/append-only/)
    await expect(pool.query('TRUNCATE client_request_activity')).rejects.toThrow(/append-only/)
    expect((await pool.query('SELECT * FROM client_request_activity ORDER BY request_version')).rows).toEqual(before)
    await expect(pool.query('UPDATE client_document_activity SET snapshot=snapshot')).rejects.toThrow(/append-only/)
    await expect(pool.query('DELETE FROM client_document_activity')).rejects.toThrow(/append-only/)
    await expect(pool.query('TRUNCATE client_document_activity')).rejects.toThrow(/append-only/)
  })
  it('rejects competing request updates across recreated store connections', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const stores: PostgresClientRequestStore[] = []
    active.push({ schema, pool, stores })
    await runMigrations(pool)
    const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
    let first = new PostgresClientRequestStore(schema.url)
    let second = new PostgresClientRequestStore(schema.url)
    stores.push(first, second)
    const created = await first.create(scope, {
      requestType: 'Transaction Question', question: 'Please clarify this transaction.', priority: 'High',
    }, 'Draft', { actor: 'Creator' })
    const id = created.request.id

    for (let round = 1; round <= 2; round++) {
      const before = await first.get(scope, id)
      expect(before).not.toBeNull()
      if (!before) throw new Error('Expected the request to exist.')
      const version = before.request.version
      expect(version).toBe(round)
      expect(await second.get(scope, id)).toEqual(before)
      const changes = [
        { kind: 'message-added', sender: 'Bookkeeper', message: `Round ${round}: first edit` },
        { kind: 'message-added', sender: 'Bookkeeper', message: `Round ${round}: second edit` },
      ] as const
      const results = await Promise.all([
        first.change(scope, id, version, changes[0], { actor: 'First editor' }),
        second.change(scope, id, version, changes[1], { actor: 'Second editor' }),
      ])
      expect(results.filter((result) => result !== null)).toHaveLength(1)
      const winnerIndex = results[0] ? 0 : 1
      const loserIndex = 1 - winnerIndex
      expect(results[loserIndex]).toBeNull()
      const winner = results[winnerIndex]
      if (!winner) throw new Error('Expected one competing edit to succeed.')
      expect(winner.request).toMatchObject({ id, ...scope, version: version + 1, status: 'Waiting for Client' })
      expect(winner.messages).toHaveLength(before.messages.length + 1)
      expect(winner.messages.slice(0, -1)).toEqual(before.messages)
      expect(winner.messages.at(-1)).toMatchObject({
        ...scope, requestId: id, requestVersion: version + 1, message: changes[winnerIndex].message,
        actor: winnerIndex === 0 ? 'First editor' : 'Second editor',
      })
      expect(winner.documents).toEqual(before.documents)
      expect(winner.activity).toHaveLength(before.activity.length + 1)
      expect(winner.activity.slice(0, -1)).toEqual(before.activity)
      expect(winner.activity.at(-1)).toMatchObject({
        ...scope, requestId: id, requestVersion: version + 1, kind: 'message-added',
        detail: changes[winnerIndex], snapshot: winner.request,
      })
      expect(await second.get(scope, id)).toEqual(winner)
      expect(await second.get({ source: 'demo', clientId: 'green-leaf-landscaping' }, id)).toBeNull()
      expect(await second.get({ source: 'quickbooks', clientId: scope.clientId }, id)).toBeNull()
      const history = await pool.query('SELECT source, client_id, request_version FROM client_request_activity WHERE request_id=$1 ORDER BY request_version', [id])
      expect(history.rows).toEqual(winner.activity.map((event) => ({
        source: scope.source, client_id: scope.clientId, request_version: event.requestVersion,
      })))

      if (round === 1) {
        await first.close()
        await second.close()
        stores.splice(0, stores.length)
        first = new PostgresClientRequestStore(schema.url)
        second = new PostgresClientRequestStore(schema.url)
        stores.push(first, second)
        expect(await first.get(scope, id)).toEqual(winner)
      }
    }
  })
  it('returns an HTTP version conflict for competing PostgreSQL request updates', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const stores: PostgresClientRequestStore[] = []
    active.push({ schema, pool, stores })
    await runMigrations(pool)
    const store = new PostgresClientRequestStore(schema.url)
    stores.push(store)
    const config: AppConfig = {
      production: false, appOrigin: 'http://localhost:5173', corsOrigins: new Set(['http://localhost:5173']),
      allowedEmails: new Set(), sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent', devBypassAuth: true,
    }
    const app = createApp({ config, quickbooks: {} as QuickBooksGateway, sessionStore: new session.MemoryStore(), clientRequestStore: store })
    const agent = request.agent(app)
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    const root = '/api/client-requests/demo/abc-plumbing/requests'
    const created = await agent.post(root).set('X-CSRF-Token', token).send({
      requestType: 'Transaction Question', question: 'Please clarify this transaction.', priority: 'High', status: 'Draft',
    })
    expect(created.status).toBe(201)
    const id = created.body.request.id
    const version = created.body.request.version
    const messages = ['First competing edit', 'Second competing edit']
    const results = await Promise.all(messages.map((message) =>
      agent.post(`${root}/${id}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: version, sender: 'Bookkeeper', message })))
    expect(results.map((result) => result.status).sort()).toEqual([200, 409])
    const winnerIndex = results.findIndex((result) => result.status === 200)
    expect(results[1 - winnerIndex].body.error).toMatch(/changed or is unavailable/i)
    const persisted = await store.get({ source: 'demo', clientId: 'abc-plumbing' }, id)
    expect(persisted?.request).toMatchObject({ version: version + 1, source: 'demo', clientId: 'abc-plumbing' })
    expect(persisted?.messages.map((message) => message.message)).toEqual([messages[winnerIndex]])
    expect(persisted?.activity.map((event) => event.kind)).toEqual(['created', 'message-added'])
  })
  it('rolls back a request change when history insertion fails', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const stores: PostgresClientRequestStore[] = []
    active.push({ schema, pool, stores })
    await runMigrations(pool)
    const store = new PostgresClientRequestStore(schema.url)
    stores.push(store)
    const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
    const created = await store.create(scope, input, 'Draft', {})
    await pool.query(`CREATE FUNCTION reject_request_activity_insert() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'test rejection'; END; $$`)
    await pool.query(`CREATE TRIGGER reject_request_activity_insert BEFORE INSERT ON client_request_activity
      FOR EACH ROW EXECUTE FUNCTION reject_request_activity_insert()`)
    await expect(store.change(scope, created.request.id, 1, { kind: 'message-added', sender: 'Bookkeeper', message: 'Test' }, {})).rejects.toThrow('test rejection')
    const persisted = await store.get(scope, created.request.id)
    expect(persisted?.request.version).toBe(1)
    expect(persisted?.messages).toEqual([])
    expect(persisted?.activity).toHaveLength(1)
  })
  it('rejects receipt completion despite legacy claimed matches without changing history', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const stores: PostgresClientRequestStore[] = []
    active.push({ schema, pool, stores })
    await runMigrations(pool)
    const store = new PostgresClientRequestStore(schema.url)
    stores.push(store)
    const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
    const created = await store.create(scope, { ...input, relatedTransactionId: 'txn-002' }, 'Waiting for Client', {})
    await store.change(scope, created.request.id, 1, { kind: 'document-added', document: {
      name: 'Legacy receipt', type: 'Receipt', matchStatus: 'Matched', matchedTransactionId: 'txn-002',
    } }, {})
    expect(await store.change(scope, created.request.id, 2, { kind: 'status-changed', status: 'Completed' }, {})).toBeNull()
    const current = await store.get(scope, created.request.id)
    expect(current?.request).toMatchObject({ version: 2, status: 'Waiting for Client' })
    expect(current?.activity).toHaveLength(2)
  })
  it('refuses pre-existing conflicting tables without changing them or migration history', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    active.push({ schema, pool, stores: [] })
    await runMigrations(pool, migrations.slice(0, 3))
    await pool.query('CREATE TABLE client_requests (marker text PRIMARY KEY)')
    await pool.query("INSERT INTO client_requests VALUES ('preserve')")
    const before = (await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows
    await expect(runMigrations(pool)).rejects.toThrow()
    expect((await pool.query('SELECT * FROM client_requests')).rows).toEqual([{ marker: 'preserve' }])
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows).toEqual(before)
  })
})
