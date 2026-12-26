import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import session from 'express-session'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { DEMO_CLIENT_ID } from '../shared/demoBooks.js'
import { PostgresDemoEntryStore } from './demoEntryStore.js'
import { PostgresDemoJournalStore } from './demoJournalStore.js'
import { PostgresDemoPaymentStore } from './demoPaymentStore.js'
import { PostgresDemoResetRepository } from './demoReset.js'
import { PostgresDemoWorkpaperStore } from './demoWorkpaperStore.js'
import { migrations, runMigrations } from './migrations.js'
import { PostgresMonthEndStore } from './monthEndStore.js'
import { PostgresReviewDecisionStore } from './reviewDecisionStore.js'
import { assertProductionDatabaseReady } from './runtimeDatabase.js'
import { createPostgresSessionStore } from './sessionStore.js'
import { PostgresReconciliationStore } from './reconciliationStore.js'
import { closeStore, createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
if (!database.ok && process.env.LEDGEROPS_REQUIRE_POSTGRES === 'true') {
  throw new Error(`Required restricted runtime tests cannot run: ${database.reason}`)
}

type ActiveFixture = {
  schema: IsolatedSchema
  admin: pg.Pool
  pools: pg.Pool[]
  stores: unknown[]
  roleName?: string
  roleCreated?: boolean
}

const activeFixtures = new Set<ActiveFixture>()

afterEach(async () => {
  const failures: unknown[] = []
  for (const fixture of activeFixtures) {
    for (const store of fixture.stores) {
      try {
        await closeStore(store)
      } catch (error) {
        failures.push(error)
      }
    }
    for (const pool of fixture.pools.filter((item) => item !== fixture.admin)) {
      try {
        await pool.end()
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
    activeFixtures.delete(fixture)
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Restricted runtime test cleanup failed.')
})

async function openFixture() {
  if (!database.ok) throw new Error('A safe PostgreSQL test database is required.')

  const schema = await createIsolatedSchema(database.url)
  const admin = new pg.Pool({ connectionString: schema.url, max: 4 })
  const fixture: ActiveFixture = { schema, admin, pools: [admin], stores: [] }
  activeFixtures.add(fixture)
  expect(await runMigrations(admin, migrations)).toEqual(migrations.map(({ version }) => version))

  const roleName = `ledgerops_runtime_test_${randomBytes(6).toString('hex')}`
  const role = pg.escapeIdentifier(roleName)
  const password = randomBytes(24).toString('hex')
  fixture.roleName = roleName
  await admin.query(
    `CREATE ROLE ${role} WITH LOGIN PASSWORD ${pg.escapeLiteral(password)}
     NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
  )
  fixture.roleCreated = true

  const schemaName = pg.escapeIdentifier(schema.schema)
  await admin.query(`GRANT USAGE ON SCHEMA ${schemaName} TO ${role}`)
  const recordTables = [
    'demo_entries',
    'demo_journals',
    'demo_payment_books',
    'demo_workpapers',
    'reconciliation_records',
    'month_end_records',
  ].map((table) => `${schemaName}.${pg.escapeIdentifier(table)}`).join(', ')
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${recordTables} TO ${role}`)
  await admin.query(`GRANT SELECT, INSERT ON TABLE ${schemaName}.review_decisions TO ${role}`)
  await admin.query(`GRANT SELECT ON TABLE ${schemaName}.ledgerops_schema_migrations TO ${role}`)

  const appUrl = new URL(schema.url)
  appUrl.username = roleName
  appUrl.password = password
  const databaseUrl = appUrl.toString()
  const runtime = new pg.Pool({ connectionString: databaseUrl, max: 3 })
  fixture.pools.push(runtime)

  return { fixture, databaseUrl, runtime, schemaName }
}

function callSession<T>(operation: (callback: (error: Error | null, value?: T) => void) => void) {
  return new Promise<T>((resolve, reject) => operation((error, value) => {
    if (error) reject(error)
    else resolve(value as T)
  }))
}

async function availablePort() {
  const server = createServer()
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Could not reserve a local test port.'))
        return
      }
      server.close((error) => error ? reject(error) : resolve(address.port))
    })
  })
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function startProductionServer(databaseUrl: string) {
  const port = await availablePort()
  const output: string[] = []
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      TEMP: process.env.TEMP ?? '',
      TMP: process.env.TMP ?? '',
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      FRONTEND_URL: 'https://ledgerops.example.invalid',
      SESSION_SECRET: randomBytes(32).toString('hex'),
      OIDC_ISSUER_URL: 'https://idp.example.invalid',
      OIDC_CLIENT_ID: 'runtime-test-client',
      OIDC_CLIENT_SECRET: 'runtime-test-secret',
      AUTH_ALLOWED_EMAILS: 'operator@example.invalid',
      QUICKBOOKS_CLIENT_ID: 'runtime-test-client',
      QUICKBOOKS_CLIENT_SECRET: 'runtime-test-secret',
      QUICKBOOKS_REDIRECT_URI: 'https://ledgerops.example.invalid/api/auth/callback',
      QUICKBOOKS_ENVIRONMENT: 'sandbox',
      DOTENV_CONFIG_PATH: path.join(process.cwd(), '.runtime-test-no-dotenv'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()))
  child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()))

  const url = `http://127.0.0.1:${port}/api/health`
  const deadline = Date.now() + 20_000
  let lastError: unknown
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Production server exited before becoming ready: ${output.join('')}`)
    }
    try {
      const response = await fetch(url)
      if (response.ok) return { child, output }
      lastError = new Error(`Health endpoint returned ${response.status}.`)
    } catch (error) {
      lastError = error
    }
    await delay(100)
  }
  await stopChild(child)
  throw new Error(`Production server did not become ready: ${String(lastError)} ${output.join('')}`)
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  child.kill('SIGTERM')
  await Promise.race([exited, delay(5_000)])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

describe.skipIf(!database.ok)('PostgreSQL restricted application runtime', () => {
  it('starts in production with the restricted role and no unapproved demo seed', async () => {
    const { fixture, databaseUrl, runtime, schemaName } = await openFixture()
    const sessionsPool = new pg.Pool({ connectionString: databaseUrl, max: 1 })
    fixture.pools.push(sessionsPool)
    const sessions = createPostgresSessionStore(databaseUrl, {
      createTableIfMissing: false,
      pool: sessionsPool,
    })

    await expect(assertProductionDatabaseReady(runtime)).rejects.toMatchObject({ code: '42P01' })
    await expect(runtime.query<{ relation: string | null }>(
      'SELECT to_regclass($1) AS relation',
      [`${fixture.schema.schema}.user_sessions`],
    )).resolves.toMatchObject({ rows: [{ relation: null }] })
    await expect(callSession<session.SessionData | null>((callback) => sessions.get('missing', callback)))
      .rejects.toMatchObject({ code: '42P01' })
    await expect(runtime.query<{ relation: string | null }>(
      'SELECT to_regclass($1) AS relation',
      [`${fixture.schema.schema}.user_sessions`],
    )).resolves.toMatchObject({ rows: [{ relation: null }] })

    await fixture.admin.query(
      `CREATE TABLE ${schemaName}.user_sessions (
         sid varchar NOT NULL PRIMARY KEY,
         sess json NOT NULL,
         expire timestamp(6) NOT NULL
       )`,
    )
    await fixture.admin.query(`CREATE INDEX IDX_user_sessions_expire ON ${schemaName}.user_sessions(expire)`)
    const role = pg.escapeIdentifier(fixture.roleName!)
    await fixture.admin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${schemaName}.user_sessions TO ${role}`,
    )
    await expect(assertProductionDatabaseReady(runtime)).resolves.toBeUndefined()

    const roleStatus = await fixture.admin.query<{
      rolname: string
      rolsuper: boolean
      rolbypassrls: boolean
      membership_count: number
      owned_tables: number
      schema_create: boolean
    }>(
      `SELECT role.rolname, role.rolsuper, role.rolbypassrls,
              (SELECT count(*)::int FROM pg_auth_members membership
               WHERE membership.member = role.oid OR membership.roleid = role.oid) AS membership_count,
              (SELECT count(*)::int FROM pg_class relation
               JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
               WHERE namespace.nspname = $1 AND relation.relkind IN ('r','p')
                 AND relation.relowner = role.oid) AS owned_tables,
              has_schema_privilege(role.rolname, $1, 'CREATE') AS schema_create
       FROM pg_roles role WHERE role.rolname = $2`,
      [fixture.schema.schema, fixture.roleName],
    )
    expect(roleStatus.rows[0]).toMatchObject({
      rolname: fixture.roleName,
      rolsuper: false,
      rolbypassrls: false,
      membership_count: 0,
      owned_tables: 0,
      schema_create: false,
    })
    await expect(runtime.query(
      `CREATE TABLE ${schemaName}.runtime_role_must_not_create (id integer)`,
    )).rejects.toMatchObject({ code: '42501' })

    const sessionsData: session.SessionData = { cookie: new session.Cookie({ maxAge: 60_000 }) }
    await callSession<void>((callback) => sessions.set('runtime-session', sessionsData, callback))
    const savedSession = await callSession<session.SessionData | null>((callback) =>
      sessions.get('runtime-session', callback),
    )
    expect(savedSession?.cookie).toBeTruthy()
    await callSession<void>((callback) => sessions.touch('runtime-session', sessionsData, callback))
    await callSession<void>((callback) => sessions.destroy('runtime-session', callback))
    await expect(callSession<session.SessionData | undefined>((callback) =>
      sessions.get('runtime-session', callback),
    )).resolves.toBeUndefined()

    const tablesBeforeStart = await fixture.schema.ownTables()
    const server = await startProductionServer(databaseUrl)
    try {
      expect(await fixture.schema.ownTables()).toEqual(tablesBeforeStart)
      const demoRows = await fixture.admin.query<{ count: number }>(
        `SELECT
           (SELECT count(*)::int FROM ${schemaName}.reconciliation_records)
           + (SELECT count(*)::int FROM ${schemaName}.month_end_records) AS count`,
      )
      expect(demoRows.rows[0].count).toBe(0)
    } finally {
      await stopChild(server.child)
    }

    const clientId = DEMO_CLIENT_ID
    const time = new Date().toISOString()
    const entries = new PostgresDemoEntryStore(databaseUrl)
    const journals = new PostgresDemoJournalStore(databaseUrl)
    const payments = new PostgresDemoPaymentStore(databaseUrl)
    const workpapers = new PostgresDemoWorkpaperStore(databaseUrl)
    const reconciliations = new PostgresReconciliationStore(databaseUrl)
    const monthEnd = new PostgresMonthEndStore(databaseUrl)
    const decisions = new PostgresReviewDecisionStore(databaseUrl)
    const reset = new PostgresDemoResetRepository(databaseUrl)
    fixture.stores.push(entries, journals, payments, workpapers, reconciliations, monthEnd, decisions, reset)

    const entryId = randomUUID()
    const entry = { id: entryId, clientId, status: 'active', version: 1, revisions: [], createdAt: time, createdBy: 'test', updatedAt: time, history: [] }
    expect(await entries.put(entry as never, 0)).toBe(true)
    expect(await entries.get(entryId)).toMatchObject({ id: entryId, version: 1 })
    expect(await entries.put({ ...entry, version: 2 } as never, 1)).toBe(true)
    expect(await entries.list(clientId)).toHaveLength(1)
    await entries.deleteClients([clientId])
    expect(await entries.get(entryId)).toBeNull()

    const journalId = randomUUID()
    const journal = { id: journalId, clientId, status: 'draft', version: 1, createdAt: time }
    expect(await journals.put(journal as never, 0)).toBe(true)
    expect(await journals.get(journalId)).toMatchObject({ id: journalId, version: 1 })
    expect(await journals.put({ ...journal, version: 2 } as never, 1)).toBe(true)
    expect(await journals.list(clientId)).toHaveLength(1)
    await journals.deleteClients([clientId])
    expect(await journals.get(journalId)).toBeNull()

    const paymentId = randomUUID()
    const payment = { id: paymentId, clientId, version: 1 }
    expect(await payments.put(payment as never, 0)).toBe(true)
    expect(await payments.get(paymentId)).toMatchObject({ id: paymentId, version: 1 })
    expect(await payments.put({ ...payment, version: 2 } as never, 1)).toBe(true)
    expect(await payments.list(clientId)).toHaveLength(1)
    await payments.deleteClients([clientId])
    expect(await payments.get(paymentId)).toBeNull()

    const workpaperId = randomUUID()
    const workpaper = { id: workpaperId, clientId, version: 1, createdAt: time, input: { period: '2026-01' } }
    expect(await workpapers.put(workpaper as never, 0)).toBe(true)
    expect(await workpapers.get(workpaperId)).toMatchObject({ id: workpaperId, version: 1 })
    expect(await workpapers.put({ ...workpaper, version: 2 } as never, 1)).toBe(true)
    expect(await workpapers.list(clientId)).toHaveLength(1)
    await workpapers.deleteClients([clientId])
    expect(await workpapers.get(workpaperId)).toBeNull()

    const reconciliationId = randomUUID()
    const reconciliation = {
      id: reconciliationId,
      source: 'demo',
      clientId,
      accountId: 'test-account',
      periodEnd: '2026-01-31',
      status: 'draft',
      version: 1,
    }
    expect(await reconciliations.put(reconciliation as never, 0)).toBe(true)
    expect(await reconciliations.get(reconciliationId)).toMatchObject({ id: reconciliationId, version: 1 })
    expect(await reconciliations.put({ ...reconciliation, version: 2 } as never, 1)).toBe(true)
    expect(await reconciliations.list({ source: 'demo', clientId })).toHaveLength(1)
    await reconciliations.deleteDemoClients([clientId])
    expect(await reconciliations.get(reconciliationId)).toBeNull()

    const monthEndId = randomUUID()
    const monthEndRecord = {
      id: monthEndId,
      source: 'demo',
      clientId,
      period: '2026-01',
      status: 'open',
      version: 1,
    }
    expect(await monthEnd.put(monthEndRecord as never, 0)).toBe(true)
    expect(await monthEnd.get(monthEndId)).toMatchObject({ id: monthEndId, version: 1 })
    expect(await monthEnd.put({ ...monthEndRecord, version: 2 } as never, 1)).toBe(true)
    expect(await monthEnd.list({ source: 'demo', clientId })).toHaveLength(1)
    await monthEnd.deleteDemoClients([clientId])
    expect(await monthEnd.get(monthEndId)).toBeNull()

    const findingId = `runtime-${randomUUID()}`
    expect(await decisions.append({
      id: randomUUID(),
      source: 'demo',
      clientId,
      clientName: 'Test client',
      findingId,
      findingType: 'other',
      issue: 'Runtime permission test',
      description: 'Disposable restricted-role integration test.',
      priority: 'Low',
      status: 'reviewing',
      at: time,
      fingerprint: `fp-${randomUUID()}`,
      version: 1,
    }, 0)).toBe(true)
    expect(await decisions.list('demo', clientId)).toMatchObject([{ findingId, version: 1 }])
    await expect(runtime.query(
      `UPDATE ${schemaName}.review_decisions SET status = 'dismissed' WHERE finding_id = $1`,
      [findingId],
    )).rejects.toMatchObject({ code: '42501' })
    await expect(runtime.query(
      `DELETE FROM ${schemaName}.review_decisions WHERE finding_id = $1`,
      [findingId],
    )).rejects.toMatchObject({ code: '42501' })

    await reset.reset([clientId])
    expect(await reconciliations.list({ source: 'demo', clientId })).not.toHaveLength(0)

    const restrictedPrivileges = await runtime.query<{
      migration_select: boolean
      migration_insert: boolean
      company_ledger_select: boolean
    }>(
      `SELECT
         has_table_privilege(current_user, $1, 'SELECT') AS migration_select,
         has_table_privilege(current_user, $1, 'INSERT') AS migration_insert,
         has_table_privilege(current_user, $2, 'SELECT') AS company_ledger_select`,
      [
        `${fixture.schema.schema}.ledgerops_schema_migrations`,
        `${fixture.schema.schema}.company_ledger_accounts`,
      ],
    )
    expect(restrictedPrivileges.rows[0]).toEqual({
      migration_select: true,
      migration_insert: false,
      company_ledger_select: false,
    })
  }, 30_000)
})
