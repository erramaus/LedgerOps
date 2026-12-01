import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryFirmStore, PostgresFirmStore, type FirmRole, type FirmStore, type MembershipStatus } from './firmStore.js'
import { migrations, runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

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
    expect(await runMigrations(pool)).toEqual([5])
    expect((await pool.query('SELECT * FROM demo_entries')).rows).toEqual(before)
    expect((await pool.query('SELECT * FROM client_requests')).rows).toEqual(requestsBefore)
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version <= 4 ORDER BY version')).rows).toEqual(history)
    for (const table of ['firms', 'firm_users', 'firm_memberships', 'firm_clients', 'client_memberships']) {
      const result = await pool.query(`SELECT count(*)::int AS count FROM ${pg.escapeIdentifier(table)}`)
      expect(result.rows[0].count).toBe(0)
    }
    expect(await runMigrations(pool)).toEqual([])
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
