import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { localAccountingMigration } from './localAccountingMigration.js'
import { localClientManagementMigration } from './localClientManagementMigration.js'
import { localJournalAuditMigration } from './localJournalAuditMigration.js'
import { localJournalMigration } from './localJournalMigration.js'
import { migrations, runMigrations } from './migrations.js'
import { PostgresLocalClientManagementStore, type LocalClientDetails } from './localClientManagement.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
if (!database.ok && process.env.LEDGEROPS_REQUIRE_POSTGRES === 'true') {
  throw new Error(`Required local client onboarding PostgreSQL tests cannot run: ${database.reason}`)
}
let schema: IsolatedSchema | undefined
let admin: pg.Pool | undefined
let store: PostgresLocalClientManagementStore | undefined
let managerRole = ''
let managerUrl = ''

afterEach(async () => {
  await store?.close()
  store = undefined
  await admin?.end()
  admin = undefined
  if (schema) {
    if (managerRole) {
      const cleanup = new pg.Pool({ connectionString: schema.url, max: 1 })
      try {
        await cleanup.query(`DROP OWNED BY ${pg.escapeIdentifier(managerRole)}`)
        await cleanup.query(`DROP ROLE ${pg.escapeIdentifier(managerRole)}`)
      } finally { await cleanup.end() }
    }
    await schema.cleanup()
    schema = undefined
  }
  managerRole = ''
  managerUrl = ''
})

describe.skipIf(!database.ok)('PostgreSQL local client onboarding', () => {
  it('persists two isolated client profiles and archives without deleting them', async () => {
    if (!database.ok) throw new Error(database.reason)
    schema = await createIsolatedSchema(database.url)
    admin = new pg.Pool({ connectionString: schema.url, max: 1 })
    await runMigrations(admin, [...migrations, localAccountingMigration, localJournalMigration, localJournalAuditMigration, localClientManagementMigration])

    managerRole = `ledgerops_management_${randomBytes(6).toString('hex')}`
    const password = randomBytes(32).toString('hex')
    const roleSql = pg.escapeIdentifier(managerRole)
    const schemaSql = pg.escapeIdentifier(schema.schema)
    await admin.query(`CREATE ROLE ${roleSql} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${password}'`)
    await admin.query(`GRANT USAGE ON SCHEMA ${schemaSql} TO ${roleSql}`)
    await admin.query(`GRANT SELECT ON firms, firm_memberships, firm_clients, client_memberships TO ${roleSql}`)
    await admin.query(`GRANT UPDATE (account_type) ON firms TO ${roleSql}`)
    await admin.query(`GRANT INSERT (id,firm_id,name,contact_name,email,phone,business_type,notes,accounting_software) ON firm_clients TO ${roleSql}`)
    await admin.query(`GRANT UPDATE (name,archived,version,contact_name,email,phone,business_type,notes,accounting_software) ON firm_clients TO ${roleSql}`)
    await admin.query(`GRANT INSERT ON client_memberships TO ${roleSql}`)
    const url = new URL(schema.url)
    url.username = managerRole
    url.password = password
    managerUrl = url.toString()

    const firmId = randomUUID()
    const userId = randomUUID()
    const initialClientId = randomUUID()
    const otherFirmId = randomUUID()
    const otherUserId = randomUUID()
    const otherClientId = randomUUID()
    await admin.query("INSERT INTO firms(id,name,account_type) VALUES($1,'Fictional onboarding firm','bookkeeper')", [firmId])
    await admin.query('INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3)', [userId, 'https://issuer.example.invalid', 'fictional-owner'])
    await admin.query("INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active')", [firmId, userId])
    await admin.query("INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,'Fictional seed company')", [initialClientId, firmId])
    await admin.query("INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')", [firmId, initialClientId, userId])
    await admin.query("INSERT INTO firms(id,name,account_type) VALUES($1,'Separate fictional firm','bookkeeper')", [otherFirmId])
    await admin.query('INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3)', [otherUserId, 'https://issuer.example.invalid', 'other-fictional-owner'])
    await admin.query("INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active')", [otherFirmId, otherUserId])
    await admin.query("INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,'Separate fictional company')", [otherClientId, otherFirmId])
    await admin.query("INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')", [otherFirmId, otherClientId, otherUserId])

    store = new PostgresLocalClientManagementStore(managerUrl)
    await store.verifyRole()
    const details: LocalClientDetails = {
      name: 'Fictional Company A', contactName: 'Fictional Person A', email: 'a@example.invalid',
      phone: '', businessType: 'Consulting', notes: 'Fictional only', accountingSoftware: 'none',
    }
    const first = await store.create({ firmId, userId }, details)
    const second = await store.create({ firmId, userId }, {
      ...details, name: 'Fictional Company B', contactName: 'Fictional Person B', email: 'b@example.invalid',
    })
    expect(first.id).not.toBe(second.id)
    expect(first.contactName).not.toBe(second.contactName)

    const edited = await store.update({ firmId, userId }, first.id, first.version, { ...details, notes: 'Updated fictional note' })
    const archived = await store.update({ firmId, userId }, second.id, second.version, { archive: true })
    expect(edited.notes).toBe('Updated fictional note')
    expect(archived.archived).toBe(true)
    await expect(store.get({ firmId, userId }, otherClientId)).rejects.toMatchObject({ code: 'NOT_FOUND' })

    await store.close()
    store = new PostgresLocalClientManagementStore(managerUrl)
    const persisted = await store.list({ firmId, userId })
    expect(persisted.clients).toHaveLength(3)
    expect(persisted.clients.find((client) => client.id === first.id)).toMatchObject({ notes: 'Updated fictional note', archived: false })
    expect(persisted.clients.find((client) => client.id === second.id)).toMatchObject({ archived: true })
    expect((await store.list({ firmId: otherFirmId, userId: otherUserId })).clients.map((client) => client.id)).toEqual([otherClientId])
  })
})
