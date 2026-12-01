import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { CompanyAccessError, MemoryFirmStore, PostgresFirmStore, type FirmStore } from './firmStore.js'
import { MemoryFirmClientRequestStore, PostgresFirmClientRequestStore } from './firmClientRequestStore.js'
import type { CompanyContext, FirmClientRequestStore, FirmRequestStatus } from '../shared/firmClientRequests.js'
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

async function postgresSetup() {
  if (!database.ok) throw new Error('A safe test database is required.')
  const schema = await createIsolatedSchema(database.url)
  const pool = new pg.Pool({ connectionString: schema.url, max: 2 })
  const firms = new PostgresFirmStore(schema.url)
  const requests = new PostgresFirmClientRequestStore(schema.url)
  active.push({ schema, pool, firms, requests })
  await runMigrations(pool)
  return { firms, requests }
}
async function memorySetup() {
  const firms = new MemoryFirmStore()
  return { firms, requests: new MemoryFirmClientRequestStore(firms) }
}
async function seed(firms: FirmStore) {
  const firm = await firms.createFirm('First firm')
  const otherFirm = await firms.createFirm('Other firm')
  const client = await firms.createClient(firm.id, 'Client')
  const otherClient = await firms.createClient(firm.id, 'Other client')
  const foreign = await firms.createClient(otherFirm.id, 'Foreign client')
  const user = await firms.createUser('https://issuer.example', 'user')
  const viewer = await firms.createUser('https://issuer.example', 'viewer')
  await firms.addFirmMember(firm.id, user.id, 'owner')
  await firms.addClientMember(firm.id, client.id, user.id)
  await firms.addFirmMember(firm.id, viewer.id, 'client_viewer')
  await firms.addClientMember(firm.id, client.id, viewer.id)
  const context: CompanyContext = { firmId: firm.id, clientId: client.id, userId: user.id }
  return { firm, otherFirm, client, otherClient, foreign, user, viewer, context }
}

function contract(label: string, setup: () => Promise<{ firms: FirmStore; requests: FirmClientRequestStore }>, skip: boolean) {
  describe.skipIf(skip)(`firm client request contract: ${label}`, () => {
    it('saves scoped requests, documents, messages and versioned history', async () => {
      const { firms, requests } = await setup()
      const { context } = await seed(firms)
      const first = await requests.create(context, '  Please provide details.  ')
      expect(first.request).toMatchObject({ firmId: context.firmId, clientId: context.clientId, question: 'Please provide details.', status: 'Draft', version: 1 })
      expect(first.activity[0]).toMatchObject({ requestId: first.request.id, requestVersion: 1, actorId: context.userId, kind: 'created', snapshot: first.request })
      const doc = await requests.change(context, first.request.id, 1, { kind: 'document-added', name: 'Receipt metadata', type: 'Receipt', date: '2026-08-20' })
      expect(doc?.documents[0]).toMatchObject({ type: 'Receipt', date: '2026-08-20' })
      const message = await requests.change(context, first.request.id, 2, { kind: 'message-added', message: 'Please review', documentIds: [doc!.documents[0].id] })
      expect(message?.messages[0]).toMatchObject({ actorId: context.userId, documentIds: [doc!.documents[0].id] })
      const updated = await requests.change(context, first.request.id, 3, { kind: 'status-changed', status: 'Sent' })
      expect(updated?.activity.map((item) => item.kind)).toEqual(['created', 'document-added', 'message-added', 'status-changed'])
      expect(updated?.activity.map((item) => item.snapshot.version)).toEqual([1, 2, 3, 4])
      expect(updated?.activity.every((item) => item.requestId === first.request.id && item.actorId === context.userId && item.requestVersion === item.snapshot.version)).toBe(true)
      expect((await requests.list(context))).toHaveLength(1)
      expect(await requests.get(context, first.request.id)).toEqual(updated)
      await expect(requests.change(context, first.request.id, 4, { kind: 'status-changed', status: 'Completed' })).rejects.toThrow('completion')
      expect((await requests.get(context, first.request.id))?.request.version).toBe(4)
    })
    it('validates business rules and preserves history on rejected changes', async () => {
      const { firms, requests } = await setup()
      const { context } = await seed(firms)
      const created = await requests.create(context, 'Question')
      await expect(requests.create(context, '  ')).rejects.toThrow('Invalid text')
      await expect(requests.change(context, created.request.id, 0, { kind: 'status-changed', status: 'Sent' })).rejects.toThrow('Invalid version')
      await expect(requests.change(context, created.request.id, 1, { kind: 'message-added', message: '  ', documentIds: [] })).rejects.toThrow('Invalid text')
      await expect(requests.change(context, created.request.id, 1, { kind: 'message-added', message: 'Hi', documentIds: [randomUUID(), 'invalid'] })).rejects.toThrow('Invalid UUID')
      const duplicate = randomUUID()
      await expect(requests.change(context, created.request.id, 1, { kind: 'message-added', message: 'Hi', documentIds: [duplicate, duplicate] })).rejects.toThrow('Invalid document IDs')
      await expect(requests.change(context, created.request.id, 1, { kind: 'document-added', name: 'Receipt', type: 'Receipt', date: '2026-02-30' })).rejects.toThrow('Invalid document metadata')
      await expect(requests.change(context, created.request.id, 1, { kind: 'status-changed', status: 'invalid' as FirmRequestStatus })).rejects.toThrow('Invalid request status')
      await expect(requests.change(context, created.request.id, 1, { kind: 'status-changed', status: 'Completed' })).rejects.toThrow('completion')
      expect(await requests.get(context, created.request.id)).toEqual(created)
      expect((await requests.list(context))).toHaveLength(1)
    })
    it('rejects unauthorized clients and guessed or indirect identifiers', async () => {
      const { firms, requests } = await setup()
      const data = await seed(firms)
      const { context } = data
      const first = await requests.create(context, 'First')
      const second = await requests.create(context, 'Second')
      expect(first.request.id).not.toBe(second.request.id)
      const doc = await requests.change(context, first.request.id, 1, { kind: 'document-added', name: 'File', type: 'Receipt' })
      await expect(requests.list({ ...context, firmId: data.otherFirm.id })).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(requests.list({ ...context, clientId: data.foreign.id })).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(requests.list({ ...context, clientId: data.otherClient.id })).rejects.toBeInstanceOf(CompanyAccessError)
      await firms.addClientMember(context.firmId, data.otherClient.id, context.userId)
      expect(await requests.get({ ...context, clientId: data.otherClient.id }, first.request.id)).toBeNull()
      await firms.addFirmMember(data.otherFirm.id, context.userId, 'bookkeeper')
      await firms.addClientMember(data.otherFirm.id, data.foreign.id, context.userId)
      const foreign = { ...context, firmId: data.otherFirm.id, clientId: data.foreign.id }
      const foreignRequest = await requests.create(foreign, 'Foreign')
      expect(await requests.get(context, foreignRequest.request.id)).toBeNull()
      expect(await requests.get(foreign, first.request.id)).toBeNull()
      expect(await requests.get(context, randomUUID())).toBeNull()
      expect(await requests.change(context, second.request.id, 1, { kind: 'message-added', message: 'Wrong document', documentIds: [doc!.documents[0].id] })).toBeNull()
      expect((await requests.get(context, second.request.id))?.request.version).toBe(1)
    })
    it('enforces read-only roles and both membership revocations', async () => {
      const { firms, requests } = await setup()
      const data = await seed(firms)
      const viewer = { ...data.context, userId: data.viewer.id }
      const created = await requests.create(data.context, 'Question')
      expect(await requests.list(viewer)).toHaveLength(1)
      await expect(requests.create(viewer, 'Denied')).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(requests.change(viewer, created.request.id, 1, { kind: 'status-changed', status: 'Sent' })).rejects.toBeInstanceOf(CompanyAccessError)
      await firms.setClientMemberStatus(data.firm.id, data.client.id, data.user.id, 'revoked')
      await expect(requests.list(data.context)).rejects.toBeInstanceOf(CompanyAccessError)
      await firms.setClientMemberStatus(data.firm.id, data.client.id, data.user.id, 'active')
      await firms.setFirmMemberStatus(data.firm.id, data.user.id, 'revoked')
      await expect(requests.create(data.context, 'Denied')).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(requests.list({ ...data.context, userId: randomUUID() })).rejects.toBeInstanceOf(CompanyAccessError)
    })
    it('requires an owner when the trusted context requests owner-only access', async () => {
      const { firms, requests } = await setup()
      const data = await seed(firms)
      const bookkeeper = await firms.createUser('https://issuer.example', 'bookkeeper')
      await firms.addFirmMember(data.firm.id, bookkeeper.id, 'bookkeeper')
      await firms.addClientMember(data.firm.id, data.client.id, bookkeeper.id)
      const context = { ...data.context, userId: bookkeeper.id }
      await requests.create(context, 'Permitted for bookkeepers')
      await expect(requests.list({ ...context, requireOwner: true })).rejects.toBeInstanceOf(CompanyAccessError)
      await expect(requests.create({ ...context, requireOwner: true }, 'Denied')).rejects.toBeInstanceOf(CompanyAccessError)
      expect(await requests.list({ ...data.context, requireOwner: true })).toHaveLength(1)
    })
    it('serializes competing writes and rejects stale versions', async () => {
      const { firms, requests } = await setup()
      const { context } = await seed(firms)
      const record = await requests.create(context, 'Question')
      const results = await Promise.all([
        requests.change(context, record.request.id, 1, { kind: 'status-changed', status: 'Sent' }),
        requests.change(context, record.request.id, 1, { kind: 'document-added', name: 'Document', type: 'Receipt' }),
      ])
      expect(results.filter(Boolean)).toHaveLength(1)
      expect((await requests.get(context, record.request.id))?.activity).toHaveLength(2)
      await expect(requests.change(context, record.request.id, 2, { kind: 'document-added', name: 'Invalid', type: 'Receipt', date: '2026-02-30' })).rejects.toThrow()
      expect((await requests.get(context, record.request.id))?.request.version).toBe(2)
    })
    it('denies access after revocation and allows it again only after explicit reactivation', async () => {
      const { firms, requests } = await setup()
      const { context } = await seed(firms)
      const created = await requests.create(context, 'Before revocation')
      await firms.setClientMemberStatus(context.firmId, context.clientId, context.userId, 'revoked')
      await expect(requests.change(context, created.request.id, 1, { kind: 'status-changed', status: 'Sent' })).rejects.toBeInstanceOf(CompanyAccessError)
      await firms.setClientMemberStatus(context.firmId, context.clientId, context.userId, 'active')
      expect((await requests.get(context, created.request.id))?.request.version).toBe(1)
    })
  })
}
contract('memory', memorySetup, false)
contract('postgres', postgresSetup, !database.ok)

describe.skipIf(!database.ok)('PostgreSQL firm-owned request constraints', () => {
  it('upgrades 005 without importing legacy requests', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 2 })
    const firms = new PostgresFirmStore(schema.url)
    const requests = new PostgresFirmClientRequestStore(schema.url)
    active.push({ schema, pool, firms, requests })
    expect(await runMigrations(pool, migrations.slice(0, 5))).toEqual([1, 2, 3, 4, 5])
    await pool.query("INSERT INTO client_requests (id,source,client_id,status,version,data) VALUES ($1,'demo','abc-plumbing','Draft',1,'{}')", [randomUUID()])
    const before = (await pool.query('SELECT * FROM client_requests')).rows
    const history = (await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows
    expect(await runMigrations(pool, migrations.slice(0, 6))).toEqual([6])
    expect((await pool.query('SELECT * FROM client_requests')).rows).toEqual(before)
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version<=5 ORDER BY version')).rows).toEqual(history)
    expect((await pool.query('SELECT count(*)::int AS n FROM firm_client_requests')).rows[0].n).toBe(0)
    expect(await runMigrations(pool, migrations.slice(0, 6))).toEqual([])
  })
  it('rolls back migration 006 when an existing later table conflicts', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 2 })
    const firms = new PostgresFirmStore(schema.url)
    const requests = new PostgresFirmClientRequestStore(schema.url)
    active.push({ schema, pool, firms, requests })
    await runMigrations(pool, migrations.slice(0, 5))
    await pool.query('CREATE TABLE firm_request_messages (marker text PRIMARY KEY)')
    await pool.query("INSERT INTO firm_request_messages VALUES ('preserve')")
    const tables = await schema.ownTables()
    const history = (await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows
    await expect(runMigrations(pool)).rejects.toMatchObject({ code: '42P07' })
    expect(await schema.ownTables()).toEqual(tables)
    expect((await pool.query('SELECT * FROM firm_request_messages')).rows).toEqual([{ marker: 'preserve' }])
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows).toEqual(history)
  })
  it('enforces composite ownership, unique IDs and append-only history', async () => {
    const { firms, requests } = await postgresSetup()
    const { pool } = active[active.length - 1]
    const data = await seed(firms)
    const request = await requests.create(data.context, 'Question')
    const second = await requests.create(data.context, 'Second')
    const doc = await requests.change(data.context, request.request.id, 1, { kind: 'document-added', name: 'Document', type: 'Receipt' })
    const msg = await requests.change(data.context, second.request.id, 1, { kind: 'message-added', message: 'Message', documentIds: [] })
    await expect(pool.query("INSERT INTO firm_client_requests (id,firm_id,client_id,question,status,version) VALUES ($1,$2,$3,'x','Draft',1)", [randomUUID(), data.otherFirm.id, data.client.id])).rejects.toMatchObject({ code: '23503' })
    await expect(pool.query("INSERT INTO firm_client_requests (id,firm_id,client_id,question,status,version) VALUES ($1,$2,$3,'x','Draft',1)", [request.request.id, data.firm.id, data.client.id])).rejects.toMatchObject({ code: '23505' })
    await expect(pool.query("INSERT INTO firm_request_documents (id,firm_id,client_id,request_id,request_version,name,document_type) VALUES ($1,$2,$3,$4,1,$5,'Receipt')", [randomUUID(), data.firm.id, data.otherClient.id, request.request.id, 'x'])).rejects.toMatchObject({ code: '23503' })
    await expect(pool.query('INSERT INTO firm_request_messages (id,firm_id,client_id,request_id,request_version,message,actor_id) VALUES ($1,$2,$3,$4,1,$5,$6)', [randomUUID(), data.firm.id, data.otherClient.id, request.request.id, 'x', data.user.id])).rejects.toMatchObject({ code: '23503' })
    await expect(pool.query("INSERT INTO firm_request_activity (id,firm_id,client_id,request_id,request_version,kind,actor_id,snapshot) VALUES ($1,$2,$3,$4,1,'created',$5,'{}')", [randomUUID(), data.firm.id, data.otherClient.id, request.request.id, data.user.id])).rejects.toMatchObject({ code: '23503' })
    await expect(pool.query('INSERT INTO firm_request_message_documents (firm_id,client_id,request_id,message_id,document_id) VALUES ($1,$2,$3,$4,$5)', [data.firm.id, data.client.id, second.request.id, msg!.messages[0].id, doc!.documents[0].id])).rejects.toMatchObject({ code: '23503' })
    await expect(pool.query('UPDATE firm_request_activity SET kind=$1 WHERE request_id=$2', ['created', request.request.id])).rejects.toThrow('append-only')
    await expect(pool.query('DELETE FROM firm_request_activity WHERE request_id=$1', [request.request.id])).rejects.toThrow('append-only')
    await expect(pool.query('TRUNCATE firm_request_activity')).rejects.toThrow('append-only')
  })
  it('rolls back the request, message and version when history insertion fails', async () => {
    const { firms, requests } = await postgresSetup()
    const { pool } = active[active.length - 1]
    const { context } = await seed(firms)
    const first = await requests.create(context, 'Question')
    await pool.query("CREATE FUNCTION fail_firm_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'history rejected'; END; $$")
    await pool.query('CREATE TRIGGER fail_firm_history BEFORE INSERT ON firm_request_activity FOR EACH ROW EXECUTE FUNCTION fail_firm_history()')
    await expect(requests.change(context, first.request.id, 1, { kind: 'message-added', message: 'Test', documentIds: [] })).rejects.toThrow('history rejected')
    expect(await requests.get(context, first.request.id)).toEqual(first)
    await expect(requests.create(context, 'Rollback')).rejects.toThrow('history rejected')
    expect(await requests.list(context)).toHaveLength(1)
  })
  it('waits for a concurrent revocation and denies the subsequent write', async () => {
    const { firms } = await postgresSetup()
    const { pool, schema } = active[active.length - 1]
    const { context } = await seed(firms)
    const url = new URL(schema.url)
    url.searchParams.set('application_name', `ledgerops_race_${randomUUID()}`)
    const requests = new PostgresFirmClientRequestStore(url.toString())
    const lock = await pool.connect()
    let pending: Promise<unknown> | undefined
    try {
      await lock.query('BEGIN')
      await lock.query("UPDATE client_memberships SET status='revoked' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [context.firmId, context.clientId, context.userId])
      pending = requests.create(context, 'Denied during revocation').then(() => 'unexpected success', (error: unknown) => error)
      let waiting = false
      for (let i = 0; i < 100; i++) {
        const probe = await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [url.searchParams.get('application_name')])
        if (probe.rowCount) { waiting = true; break }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(waiting).toBe(true)
      await lock.query('COMMIT')
      expect(await pending).toBeInstanceOf(CompanyAccessError)
      pending = undefined
      expect((await pool.query('SELECT count(*)::int AS n FROM firm_client_requests')).rows[0].n).toBe(0)
    } finally {
      await lock.query('ROLLBACK')
      if (pending) await pending
      lock.release()
      await requests.close()
    }
  })
  it('holds membership locks until an already-authorized write commits', async () => {
    const { firms, requests: original } = await postgresSetup()
    const { pool, schema } = active[active.length - 1]
    const { context } = await seed(firms)
    const created = await original.create(context, 'Before revocation')
    const url = new URL(schema.url)
    const appName = `ledgerops_write_${randomUUID()}`
    url.searchParams.set('application_name', appName)
    const requests = new PostgresFirmClientRequestStore(url.toString())
    const revocationUrl = new URL(schema.url)
    const revocationName = `ledgerops_revoke_${randomUUID()}`
    revocationUrl.searchParams.set('application_name', revocationName)
    const revoker = new pg.Pool({ connectionString: revocationUrl.toString(), max: 1 })
    const blocker = await pool.connect()
    let write: Promise<unknown> | undefined
    let revoke: Promise<unknown> | undefined
    const waitForLock = async (name: string) => {
      for (let i = 0; i < 100; i++) {
        const probe = await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [name])
        if (probe.rowCount) return true
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      return false
    }
    try {
      await blocker.query('BEGIN')
      await blocker.query('SELECT id FROM firm_client_requests WHERE id=$1 FOR UPDATE', [created.request.id])
      write = requests.change(context, created.request.id, 1, { kind: 'status-changed', status: 'Sent' })
      expect(await waitForLock(appName)).toBe(true)
      revoke = revoker.query("UPDATE client_memberships SET status='revoked' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [context.firmId, context.clientId, context.userId])
      expect(await waitForLock(revocationName)).toBe(true)
      await blocker.query('COMMIT')
      expect(await write).toMatchObject({ request: { version: 2, status: 'Sent' } })
      write = undefined
      await revoke
      revoke = undefined
      await expect(original.get(context, created.request.id)).rejects.toBeInstanceOf(CompanyAccessError)
    } finally {
      await blocker.query('ROLLBACK')
      if (write) await write.catch(() => undefined)
      if (revoke) await revoke.catch(() => undefined)
      blocker.release()
      await requests.close()
      await revoker.end()
    }
  })
})
