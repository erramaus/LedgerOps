import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool, PoolClient } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { migrations, runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
if (!database.ok && process.env.LEDGEROPS_REQUIRE_POSTGRES === 'true') {
  throw new Error(`Required company ledger security tests cannot run: ${database.reason}`)
}

type ActiveFixture = {
  schema: IsolatedSchema
  admin: Pool
  app?: Pool
  roleName?: string
  roleCreated?: boolean
  secret?: Buffer
}

type Fixture = {
  schema: IsolatedSchema
  admin: Pool
  app: Pool
  roleName: string
  secret: Buffer
  firmId: string
  userId: string
  companyId: string
  otherCompanyId: string
  issuer: string
  subject: string
  debitAccountId: string
  creditAccountId: string
  otherAccountId: string
  journalId: string
}

const activeFixtures: ActiveFixture[] = []

afterEach(async () => {
  const failures: unknown[] = []
  for (const fixture of activeFixtures.splice(0)) {
    if (fixture.app) {
      try {
        await fixture.app.end()
      } catch (error) {
        failures.push(error)
      }
    }
    if (fixture.roleCreated && fixture.roleName) {
      const role = pg.escapeIdentifier(fixture.roleName)
      try {
        await fixture.admin.query(`DROP OWNED BY ${role}`)
        await fixture.admin.query(`DROP ROLE ${role}`)
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      await fixture.admin.end()
    } catch (error) {
      failures.push(error)
    }
    try {
      await fixture.schema.cleanup()
    } catch (error) {
      failures.push(error)
    }
    fixture.secret?.fill(0)
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Company ledger security test cleanup failed.')
})

async function transaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Company ledger security test transaction and rollback failed.')
    }
    throw error
  } finally {
    client.release()
  }
}

async function inCompanyContext<T>(
  pool: Pool,
  token: string | undefined,
  operation: (client: PoolClient) => Promise<T>,
) {
  return transaction(pool, async (client) => {
    if (token !== undefined) {
      await client.query(
        "SELECT set_config('ledgerops.company_context', $1, true)",
        [token],
      )
    }
    return operation(client)
  })
}

async function insertAudit(
  client: PoolClient,
  fixture: Pick<Fixture, 'firmId' | 'userId'>,
  companyId: string,
  recordType: string,
  recordId: string,
  action: string,
  previousVersion: number | null,
  resultingVersion: number,
) {
  await client.query(
    `INSERT INTO company_ledger_audit
     (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      randomUUID(),
      fixture.firmId,
      companyId,
      recordType,
      recordId,
      fixture.userId,
      action,
      previousVersion,
      resultingVersion,
    ],
  )
}

async function setup(): Promise<Fixture> {
  if (!database.ok) throw new Error('A safe PostgreSQL test database is required.')

  const schema = await createIsolatedSchema(database.url)
  const admin = new pg.Pool({ connectionString: schema.url, max: 4 })
  const resource: ActiveFixture = { schema, admin }
  activeFixtures.push(resource)

  await runMigrations(admin, migrations.slice(0, 11))

  const firmId = randomUUID()
  const userId = randomUUID()
  const companyId = randomUUID()
  const otherCompanyId = randomUUID()
  const issuer = 'https://ledger-security-test.example.invalid'
  const subject = randomUUID()
  const debitAccountId = randomUUID()
  const creditAccountId = randomUUID()
  const otherAccountId = randomUUID()
  const journalId = randomUUID()
  const initial = {
    firmId,
    userId,
    companyId,
    otherCompanyId,
    issuer,
    subject,
    debitAccountId,
    creditAccountId,
    otherAccountId,
    journalId,
  }

  await transaction(admin, async (client) => {
    await client.query(
      "INSERT INTO firms(id,name,account_type) VALUES($1,'Fictional security test firm','bookkeeper')",
      [firmId],
    )
    await client.query(
      'INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3)',
      [userId, issuer, subject],
    )
    await client.query(
      "INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active')",
      [firmId, userId],
    )
    await client.query(
      'INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3),($4,$2,$5)',
      [companyId, firmId, 'Fictional Client A', otherCompanyId, 'Fictional Client B'],
    )
    await client.query(
      "INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active'),($1,$4,$3,'active')",
      [firmId, companyId, userId, otherCompanyId],
    )
    await client.query(
      `INSERT INTO company_accounting_periods
       (firm_id,company_id,period_key,period_start,period_end,updated_by)
       VALUES($1,$2,'2025-01','2025-01-01','2025-01-31',$3)`,
      [firmId, companyId, userId],
    )
    await insertAudit(client, initial, companyId, 'period', '2025-01', 'period.create', null, 1)

    for (const account of [
      { id: debitAccountId, company: companyId, code: '1000', name: 'Fictional Cash', class: 'asset' },
      { id: creditAccountId, company: companyId, code: '3000', name: 'Fictional Equity', class: 'equity' },
      { id: otherAccountId, company: otherCompanyId, code: '1000', name: 'Fictional Client B Cash', class: 'asset' },
    ]) {
      await client.query(
        `INSERT INTO company_ledger_accounts
         (firm_id,company_id,id,code,name,account_class,created_by,updated_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$7)`,
        [firmId, account.company, account.id, account.code, account.name, account.class, userId],
      )
      await insertAudit(client, initial, account.company, 'account', account.id, 'account.create', null, 1)
    }

    await client.query(
      `INSERT INTO company_journal_entries
       (firm_id,company_id,id,period_key,entry_date,memo,entry_kind,created_by,updated_by)
       VALUES($1,$2,$3,'2025-01','2025-01-15','Fictional balanced draft','manual',$4,$4)`,
      [firmId, companyId, journalId, userId],
    )
    await insertAudit(client, initial, companyId, 'journal-entry', journalId, 'journal.draft', null, 1)

    for (const line of [
      { number: 1, accountId: debitAccountId, debit: 5000, credit: 0 },
      { number: 2, accountId: creditAccountId, debit: 0, credit: 5000 },
    ]) {
      const current = (await client.query<{ version: number }>(
        `SELECT version FROM company_journal_entries
         WHERE firm_id=$1 AND company_id=$2 AND id=$3 FOR UPDATE`,
        [firmId, companyId, journalId],
      )).rows[0]
      if (!current) throw new Error('The fictional draft journal was not created.')
      await client.query(
        `UPDATE company_journal_entries SET updated_by=$4,version=version+1
         WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [firmId, companyId, journalId, userId],
      )
      await client.query(
        `INSERT INTO company_journal_lines
         (firm_id,company_id,entry_id,line_id,line_number,account_id,debit_cents,credit_cents)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          firmId,
          companyId,
          journalId,
          randomUUID(),
          line.number,
          line.accountId,
          line.debit,
          line.credit,
        ],
      )
      await insertAudit(
        client,
        initial,
        companyId,
        'journal-entry',
        journalId,
        'journal.draft.edit',
        current.version,
        current.version + 1,
      )
    }
  })

  await runMigrations(admin)

  const secret = randomBytes(32)
  resource.secret = secret
  await admin.query(
    'INSERT INTO ledgerops_context_keys(key_id,key_value) VALUES(1,$1)',
    [secret],
  )

  const roleName = `ledgerops_test_app_${randomBytes(6).toString('hex')}`
  const role = pg.escapeIdentifier(roleName)
  const password = randomBytes(24).toString('hex')
  resource.roleName = roleName
  await admin.query(
    `CREATE ROLE ${role} WITH LOGIN PASSWORD '${password}'
     NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
  )
  resource.roleCreated = true

  const schemaName = pg.escapeIdentifier(schema.schema)
  await admin.query(`GRANT USAGE ON SCHEMA ${schemaName} TO ${role}`)
  await admin.query(
    `GRANT EXECUTE ON FUNCTION
       ${schemaName}.ledgerops_company_scope_allowed(uuid,uuid,boolean),
       ${schemaName}.ledgerops_context_key_configured()
     TO ${role}`,
  )
  await admin.query(
    `GRANT SELECT ON TABLE
       ${schemaName}.firms,
       ${schemaName}.firm_users,
       ${schemaName}.firm_memberships,
       ${schemaName}.firm_clients,
       ${schemaName}.client_memberships,
       ${schemaName}.company_ledger_settings,
       ${schemaName}.company_ledger_accounts,
       ${schemaName}.company_accounting_periods,
       ${schemaName}.company_journal_entries,
       ${schemaName}.company_journal_lines,
       ${schemaName}.company_transaction_references,
       ${schemaName}.company_ledger_audit
     TO ${role}`,
  )
  await admin.query(
    `GRANT UPDATE ON TABLE
       ${schemaName}.company_ledger_accounts,
       ${schemaName}.company_journal_entries
     TO ${role}`,
  )
  await admin.query(
    `GRANT UPDATE (status) ON TABLE ${schemaName}.company_accounting_periods TO ${role}`,
  )
  await admin.query(`GRANT INSERT ON TABLE ${schemaName}.company_ledger_audit TO ${role}`)

  const appUrl = new URL(schema.url)
  appUrl.username = roleName
  appUrl.password = password
  const app = new pg.Pool({ connectionString: appUrl.toString(), max: 2 })
  resource.app = app
  await app.query('SELECT current_user')

  return {
    schema,
    admin,
    app,
    roleName,
    secret,
    ...initial,
  }
}

function companyContext(fixture: Fixture, companyId = fixture.companyId) {
  const now = Date.now()
  const payload = Buffer.from(JSON.stringify({
    firmId: fixture.firmId,
    companyId,
    userId: fixture.userId,
    issuer: fixture.issuer,
    subject: fixture.subject,
    issuedAt: now,
    expiresAt: now + 30_000,
    nonce: randomUUID(),
  }))
  const signature = createHmac('sha256', fixture.secret).update(payload).digest('hex')
  return `${payload.toString('base64url')}.${signature}`
}

describe.skipIf(!database.ok)('PostgreSQL company ledger RLS security', () => {
  it('uses a non-owner runtime role with explicit grants and a disposable context key', async () => {
    const fixture = await setup()
    const role = await fixture.admin.query<{
      oid: string
      rolsuper: boolean
      rolbypassrls: boolean
      member_count: number
    }>(
      `SELECT role.oid::text AS oid, role.rolsuper, role.rolbypassrls,
              (SELECT count(*)::int FROM pg_auth_members membership
               WHERE membership.member = role.oid OR membership.roleid = role.oid) AS membership_count
       FROM pg_roles role WHERE role.rolname = $1`,
      [fixture.roleName],
    )
    expect(role.rows).toHaveLength(1)
    expect(role.rows[0]).toMatchObject({ rolsuper: false, rolbypassrls: false, membership_count: 0 })

    const ownership = await fixture.admin.query<{ table_owners: number; function_owners: number }>(
      `SELECT
         (SELECT count(*)::int FROM pg_class relation
          JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
          WHERE namespace.nspname = $1
            AND relation.relkind IN ('r','p')
            AND relation.relowner = $2::oid) AS table_owners,
         (SELECT count(*)::int FROM pg_proc function_data
          JOIN pg_namespace namespace ON namespace.oid = function_data.pronamespace
          WHERE namespace.nspname = $1
            AND function_data.proowner = $2::oid) AS function_owners`,
      [fixture.schema.schema, role.rows[0].oid],
    )
    expect(ownership.rows[0]).toEqual({ table_owners: 0, function_owners: 0 })

    const currentUser = await fixture.app.query<{ current_user: string }>('SELECT current_user')
    expect(currentUser.rows[0].current_user).toBe(fixture.roleName)
    const periodUpdate = await fixture.app.query<{
      table_update: boolean
      status_update: boolean
    }>(
      `SELECT has_table_privilege(current_user,$1::regclass,'UPDATE') AS table_update,
              has_column_privilege(current_user,$1::regclass,'status','UPDATE') AS status_update`,
      [`${fixture.schema.schema}.company_accounting_periods`],
    )
    expect(periodUpdate.rows[0]).toEqual({ table_update: false, status_update: true })
    await expect(fixture.app.query(
      `SELECT ${pg.escapeIdentifier(fixture.schema.schema)}.ledgerops_context_key_configured() AS configured`,
    )).resolves.toMatchObject({ rows: [{ configured: true }] })
    await expect(fixture.app.query(
      `SELECT key_value FROM ${pg.escapeIdentifier(fixture.schema.schema)}.ledgerops_context_keys`,
    )).rejects.toMatchObject({ code: '42501' })
    await expect(fixture.app.query(
      `SELECT ${pg.escapeIdentifier(fixture.schema.schema)}.ledgerops_company_context_claims()`,
    )).rejects.toMatchObject({ code: '42501' })
    await expect(fixture.app.query(
      `UPDATE ${pg.escapeIdentifier(fixture.schema.schema)}.firm_memberships
       SET status='revoked' WHERE firm_id=$1 AND user_id=$2`,
      [fixture.firmId, fixture.userId],
    )).rejects.toMatchObject({ code: '42501' })
    await expect(fixture.app.query(
      `UPDATE ${pg.escapeIdentifier(fixture.schema.schema)}.company_accounting_periods
       SET updated_at=updated_at WHERE firm_id=$1 AND company_id=$2`,
      [fixture.firmId, fixture.companyId],
    )).rejects.toMatchObject({ code: '42501' })
  })

  it('isolates company reads and writes, fails closed without valid context, and honors revocation', async () => {
    const fixture = await setup()
    const schema = pg.escapeIdentifier(fixture.schema.schema)
    const token = companyContext(fixture)
    const validRead = await inCompanyContext(fixture.app, token, (client) =>
      client.query<{ id: string; company_id: string }>(
        `SELECT id,company_id FROM ${schema}.company_ledger_accounts ORDER BY id`,
      ))
    expect(validRead.rows.map((row) => row.id).sort()).toEqual(
      [fixture.debitAccountId, fixture.creditAccountId].sort(),
    )
    expect(validRead.rows.every((row) => row.company_id === fixture.companyId)).toBe(true)

    const otherClientRead = await inCompanyContext(fixture.app, token, (client) =>
      client.query(
        `SELECT id FROM ${schema}.company_ledger_accounts WHERE company_id=$1`,
        [fixture.otherCompanyId],
      ))
    expect(otherClientRead.rows).toEqual([])

    const missingContextRead = await inCompanyContext(fixture.app, undefined, (client) =>
      client.query(
        `SELECT id FROM ${schema}.company_ledger_accounts WHERE company_id=$1`,
        [fixture.companyId],
      ))
    expect(missingContextRead.rows).toEqual([])

    const invalidContext = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`
    const invalidContextRead = await inCompanyContext(fixture.app, invalidContext, (client) =>
      client.query(
        `SELECT id FROM ${schema}.company_ledger_accounts WHERE company_id=$1`,
        [fixture.companyId],
      ))
    expect(invalidContextRead.rows).toEqual([])

    const unauthorizedWrite = await inCompanyContext(fixture.app, token, (client) =>
      client.query(
        `UPDATE ${schema}.company_ledger_accounts SET name='Unauthorized edit'
         WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [fixture.firmId, fixture.otherCompanyId, fixture.otherAccountId],
      ))
    expect(unauthorizedWrite.rowCount).toBe(0)

    const missingContextWrite = await inCompanyContext(fixture.app, undefined, (client) =>
      client.query(
        `UPDATE ${schema}.company_ledger_accounts SET name='Missing-context edit'
         WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [fixture.firmId, fixture.companyId, fixture.debitAccountId],
      ))
    expect(missingContextWrite.rowCount).toBe(0)

    const invalidContextWrite = await inCompanyContext(fixture.app, invalidContext, (client) =>
      client.query(
        `UPDATE ${schema}.company_ledger_accounts SET name='Invalid-context edit'
         WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [fixture.firmId, fixture.companyId, fixture.debitAccountId],
      ))
    expect(invalidContextWrite.rowCount).toBe(0)

    const otherAccount = await fixture.admin.query<{ name: string }>(
      `SELECT name FROM ${schema}.company_ledger_accounts WHERE id=$1`,
      [fixture.otherAccountId],
    )
    expect(otherAccount.rows[0].name).toBe('Fictional Client B Cash')

    await fixture.admin.query(
      `UPDATE ${schema}.firm_memberships SET status='revoked'
       WHERE firm_id=$1 AND user_id=$2`,
      [fixture.firmId, fixture.userId],
    )
    const revokedMembershipRead = await inCompanyContext(fixture.app, token, (client) =>
      client.query(
        `SELECT id FROM ${schema}.company_ledger_accounts WHERE company_id=$1`,
        [fixture.companyId],
      ))
    expect(revokedMembershipRead.rows).toEqual([])
  })

  it('allows authorized draft edits and rejects direct SQL posting', async () => {
    const fixture = await setup()
    const schema = pg.escapeIdentifier(fixture.schema.schema)
    const token = companyContext(fixture)
    const current = (await fixture.admin.query<{ version: number }>(
      `SELECT version FROM ${schema}.company_journal_entries WHERE id=$1`,
      [fixture.journalId],
    )).rows[0]
    if (!current) throw new Error('The fictional draft journal was not created.')

    const editedVersion = current.version + 1
    const draftEdit = await inCompanyContext(fixture.app, token, async (client) => {
      const result = await client.query(
        `UPDATE ${schema}.company_journal_entries
         SET memo='Authorized draft edit',updated_by=$1,version=version+1
         WHERE firm_id=$2 AND company_id=$3 AND id=$4 AND version=$5
         RETURNING status,version`,
        [fixture.userId, fixture.firmId, fixture.companyId, fixture.journalId, current.version],
      )
      await insertAudit(
        client,
        fixture,
        fixture.companyId,
        'journal-entry',
        fixture.journalId,
        'journal.draft.edit',
        current.version,
        editedVersion,
      )
      return result
    })
    expect(draftEdit.rows).toEqual([{ status: 'draft', version: editedVersion }])

    await expect(inCompanyContext(fixture.app, token, (client) =>
      client.query(
        `UPDATE ${schema}.company_journal_entries
         SET status='posted',posted_by=$1,updated_by=$1,version=version+1
         WHERE firm_id=$2 AND company_id=$3 AND id=$4`,
        [fixture.userId, fixture.firmId, fixture.companyId, fixture.journalId],
      ))).rejects.toMatchObject({
      code: '23514',
      constraint: 'company_journal_posting_disabled',
    })

    const unchangedDraft = await inCompanyContext(fixture.app, token, (client) =>
      client.query<{ status: string; memo: string; version: number }>(
        `SELECT status,memo,version FROM ${schema}.company_journal_entries WHERE id=$1`,
        [fixture.journalId],
      ))
    expect(unchangedDraft.rows).toEqual([{
      status: 'draft',
      memo: 'Authorized draft edit',
      version: editedVersion,
    }])

    await expect(fixture.app.query(
      `ALTER TABLE ${schema}.company_journal_entries
       DROP CONSTRAINT company_journal_posting_disabled`,
    )).rejects.toMatchObject({ code: '42501' })
  })
})
