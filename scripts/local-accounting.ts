import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import pg from 'pg'
import { migrations, runMigrations } from '../server/migrations.js'
import { localAccountingMigration } from '../server/localAccountingMigration.js'
import { localJournalMigration } from '../server/localJournalMigration.js'
import { localJournalAuditMigration } from '../server/localJournalAuditMigration.js'
import { localClientManagementMigration } from '../server/localClientManagementMigration.js'
import { localQuickBooksMigration } from '../server/localQuickBooksMigration.js'
import { localQuickBooksReviewMigration } from '../server/localQuickBooksReviewMigration.js'
import { localQuickBooksHistoryMigration } from '../server/localQuickBooksHistoryMigration.js'
import { localStatementImportMigration } from '../server/localStatementImportMigration.js'
import { localQuickBooksConfig, localQuickBooksKeyVerifier } from '../server/localQuickBooks.js'
import { COMPANY_LEDGER_CONTEXT_SETTING, createCompanyLedgerContextToken } from '../server/companyLedgerContext.js'
import { bookkeeperDatabaseAction, localWorkspace, localWorkspaceDatabase, localWorkspaceDirectory } from './local-workspace-target.js'

type Settings = {
  role: string
  rolePassword: string
  managementRole?: string
  managementRolePassword?: string
  sessionSecret: string
  contextSecret: string
  oidcSecret: string
  adminPassword: string
  initialPassword: string
  firmId: string
  companyId: string
  userId: string
  cashId: string
  expenseId: string
}

class LocalSetupError extends Error {}

const container = 'ledgerops-pg18-test'
const keycloak = 'ledgerops-local-keycloak'
const issuer = 'http://localhost:18080/realms/ledgerops-local'
const email = 'ledgerops.dev@example.invalid'
const workspace = localWorkspace(process.env.LEDGEROPS_LOCAL_WORKSPACE)
const database = localWorkspaceDatabase(workspace)
const directory = path.join(process.env.LOCALAPPDATA || '', 'LedgerOps', localWorkspaceDirectory(workspace))
const settingsFile = path.join(directory, 'settings.json')
const identityDirectory = path.join(process.env.LOCALAPPDATA || '', 'LedgerOps', 'accounting-dev')
const realmFile = path.join(identityDirectory, 'ledgerops-local-realm.json')
const random = () => randomBytes(32).toString('hex')
let phase = 'configuration'

function docker(args: string[], env?: NodeJS.ProcessEnv) {
  return execFileSync('docker', args, { encoding: 'utf8', env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function localDocker() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || process.env.DOCKER_HOST
    || !docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']).startsWith('npipe:///')) {
    throw new LocalSetupError('A local Windows Docker Desktop daemon is required.')
  }
}

function readSettings(file: string): Settings {
  const value = JSON.parse(readFileSync(file, 'utf8')) as Settings
  const secrets = [value.rolePassword, value.sessionSecret, value.contextSecret, value.oidcSecret, value.adminPassword]
  const ids = [value.firmId, value.companyId, value.userId, value.cashId, value.expenseId]
  if (!/^ledgerops_workspace_[a-f0-9]{12}$/.test(value.role)
    || secrets.some((item) => typeof item !== 'string' || !/^[a-f0-9]{64}$/.test(item))
    || typeof value.initialPassword !== 'string' || value.initialPassword.length < 12
    || ids.some((item) => typeof item !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item))) {
    throw new LocalSetupError('The local settings file is invalid. No settings were changed.')
  }
  if ((value.managementRole === undefined) !== (value.managementRolePassword === undefined)
    || (value.managementRole !== undefined && (!/^ledgerops_management_[a-f0-9]{12}$/.test(value.managementRole)
      || !/^[a-f0-9]{64}$/.test(value.managementRolePassword!)))) {
    throw new LocalSetupError('The local management settings are invalid. No settings were changed.')
  }
  return value
}

function settings(): { value: Settings; created: boolean } {
  if (existsSync(settingsFile)) return { value: readSettings(settingsFile), created: false }
  let identity: Settings | undefined
  let initialPassword = process.env.LEDGEROPS_INITIAL_USER_PASSWORD
  if (workspace === 'bookkeeper') {
    const existing = path.join(identityDirectory, 'settings.json')
    if (!existsSync(existing)) throw new LocalSetupError('The existing local identity settings are required before creating a Bookkeeper workspace.')
    identity = readSettings(existing)
    initialPassword = identity.initialPassword
  } else {
    if (!initialPassword || initialPassword.length < 12) {
      throw new LocalSetupError('A password of at least 12 characters is required only for initial local identity creation.')
    }
    if (docker(['ps', '-a', '--format', '{{.Names}}']).split(/\r?\n/).includes(keycloak)) {
      throw new LocalSetupError('An existing local identity provider was found without its settings. Refusing to replace it.')
    }
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const value: Settings = {
    role: `ledgerops_workspace_${randomBytes(6).toString('hex')}`,
    rolePassword: random(), sessionSecret: random(), contextSecret: random(), oidcSecret: identity?.oidcSecret ?? random(),
    adminPassword: identity?.adminPassword ?? random(), initialPassword: initialPassword!,
    managementRole: `ledgerops_management_${randomBytes(6).toString('hex')}`, managementRolePassword: random(),
    firmId: randomUUID(), companyId: randomUUID(), userId: identity?.userId ?? randomUUID(), cashId: randomUUID(), expenseId: randomUUID(),
  }
  writeFileSync(settingsFile, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  return { value, created: true }
}

function databaseUrl(user: string, password: string, target = database) {
  const url = new URL(`postgresql://127.0.0.1:55432/${target}`)
  url.username = user
  url.password = password
  return url.toString()
}

async function provisionDatabase(value: Settings, settingsCreated: boolean) {
  if (!docker(['ps', '-a', '--format', '{{.Names}}']).split(/\r?\n/).includes(container)) {
    throw new LocalSetupError('Docker container ledgerops-pg18-test is missing; start the expected local PostgreSQL 18 container.')
  }
  const details = JSON.parse(docker(['inspect', container, '--format', '{{json .}}'])) as {
    Config: { Image: string }; State: { Running: boolean }
    HostConfig: { PortBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> }
  }
  const binding = details.HostConfig.PortBindings['5432/tcp']
  if (details.Config.Image !== 'postgres:18' || binding?.length !== 1
    || binding[0].HostIp !== '127.0.0.1' || binding[0].HostPort !== '55432') {
    throw new LocalSetupError('The PostgreSQL container must be postgres:18 on 127.0.0.1:55432.')
  }
  if (!details.State.Running) docker(['start', container])
  const adminUser = docker(['exec', container, 'printenv', 'POSTGRES_USER'])
  const adminPassword = docker(['exec', container, 'printenv', 'POSTGRES_PASSWORD'])
  if (workspace === 'bookkeeper') {
    const maintenance = new pg.Pool({ connectionString: databaseUrl(adminUser, adminPassword, 'postgres'), max: 1 })
    try {
      const version = await maintenance.query<{ major: number }>("SELECT current_setting('server_version_num')::int / 10000 AS major")
      if (version.rows[0]?.major !== 18) throw new LocalSetupError('Unexpected local PostgreSQL version.')
      const marker = `ledgerops-local-bookkeeper:${value.firmId}`
      const found = await maintenance.query<{ marker: string | null }>(
        "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname=$1", [database],
      )
      let action: 'create' | 'use'
      try {
        action = bookkeeperDatabaseAction(settingsCreated, Boolean(found.rowCount), found.rows[0]?.marker ?? null, marker)
      } catch (error) {
        throw new LocalSetupError(error instanceof Error ? error.message : 'The Bookkeeper database could not be verified.')
      }
      if (action === 'create') {
        await maintenance.query(`CREATE DATABASE ${pg.escapeIdentifier(database)} TEMPLATE template0`)
        await maintenance.query(`COMMENT ON DATABASE ${pg.escapeIdentifier(database)} IS ${pg.escapeLiteral(marker)}`)
      }
    } finally {
      await maintenance.end()
    }
  }
  const admin = new pg.Pool({ connectionString: databaseUrl(adminUser, adminPassword), max: 1 })
  try {
    const check = await admin.query<{ db: string; major: number }>("SELECT current_database() AS db, current_setting('server_version_num')::int / 10000 AS major")
    if (check.rows[0]?.db !== database || check.rows[0].major !== 18) throw new LocalSetupError('Unexpected PostgreSQL workspace target.')
    phase = 'database migrations'
    const schema = await admin.query<{ hasFirms: boolean }>("SELECT to_regclass('public.firms') IS NOT NULL AS \"hasFirms\"")
    const existingFirm = schema.rows[0]?.hasFirms
      ? await admin.query<{ id: string }>('SELECT id FROM firms LIMIT 2')
      : { rowCount: 0, rows: [] }
    if (existingFirm.rowCount && (existingFirm.rowCount !== 1 || existingFirm.rows[0].id !== value.firmId)) {
      throw new LocalSetupError('The workspace contains an unrelated firm; refusing to run migrations.')
    }
    if (existingFirm.rowCount) {
      const accountTypeColumn = await admin.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='firms' AND column_name='account_type'",
      )
      if (accountTypeColumn.rowCount) {
        const accountType = await admin.query<{ account_type: string }>('SELECT account_type FROM firms WHERE id=$1', [value.firmId])
        if (accountType.rows[0]?.account_type !== workspace) {
          throw new LocalSetupError('The existing firm account type does not match the selected workspace.')
        }
      } else if (workspace === 'bookkeeper') {
        throw new LocalSetupError('The existing firm account type cannot be verified for Bookkeeper mode.')
      }
    }
    if (!existingFirm.rowCount && !value.managementRole) {
      value.managementRole = `ledgerops_management_${randomBytes(6).toString('hex')}`
      value.managementRolePassword = random()
      writeFileSync(settingsFile, JSON.stringify(value), { mode: 0o600 })
    }
    const onboardingSchema = schema.rows[0]?.hasFirms
      ? await admin.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='firm_clients' AND column_name='accounting_software'")
      : { rowCount: 0 }
    if (value.managementRole && existingFirm.rowCount && !onboardingSchema.rowCount) {
      throw new LocalSetupError('This local database is already initialized without client onboarding. Refusing to modify its existing schema or account type.')
    }
    if (process.env.LEDGEROPS_LOCAL_QUICKBOOKS === 'true' && (!value.managementRole || !value.managementRolePassword)) {
      throw new LocalSetupError('Local QuickBooks requires an existing restricted client-management role.')
    }
    try {
      const localMigrations = [...migrations, localAccountingMigration, localJournalMigration, localJournalAuditMigration]
      if (onboardingSchema.rowCount || (!existingFirm.rowCount && value.managementRole)) localMigrations.push(localClientManagementMigration)
      const history = await admin.query<{ present: boolean }>("SELECT to_regclass('ledgerops_schema_migrations') IS NOT NULL AS present")
      const previouslyEnabled = history.rows[0]?.present
        ? Boolean((await admin.query('SELECT 1 FROM ledgerops_schema_migrations WHERE version=17')).rowCount)
        : false
      if (previouslyEnabled || process.env.LEDGEROPS_LOCAL_QUICKBOOKS === 'true') {
        if (localMigrations.length !== 16) throw new LocalSetupError('Local QuickBooks requires client onboarding in this workspace.')
        localMigrations.push(localQuickBooksMigration)
      }
      const reviewPreviouslyEnabled = history.rows[0]?.present
        ? Boolean((await admin.query('SELECT 1 FROM ledgerops_schema_migrations WHERE version=18')).rowCount)
        : false
      if (reviewPreviouslyEnabled || process.env.LEDGEROPS_LOCAL_QUICKBOOKS === 'true') {
        localMigrations.push(localQuickBooksReviewMigration)
      }
      const historyPreviouslyEnabled = history.rows[0]?.present
        ? Boolean((await admin.query('SELECT 1 FROM ledgerops_schema_migrations WHERE version=19')).rowCount)
        : false
      if (historyPreviouslyEnabled || process.env.LEDGEROPS_LOCAL_QUICKBOOKS === 'true') {
        localMigrations.push(localQuickBooksHistoryMigration)
      }
      const statementPreviouslyEnabled = history.rows[0]?.present
        ? Boolean((await admin.query('SELECT 1 FROM ledgerops_schema_migrations WHERE version=20')).rowCount)
        : false
      if (statementPreviouslyEnabled || process.env.LEDGEROPS_LOCAL_QUICKBOOKS === 'true') {
        localMigrations.push(localStatementImportMigration)
      }
      await runMigrations(admin, localMigrations)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === '23505'
        && 'constraint' in error && error.constraint === 'company_ledger_accounts_local_name') {
        throw new LocalSetupError('Account management cannot be enabled while a company has duplicate account names. No migration changes were committed.')
      }
      throw error
    }
    phase = 'database provisioning'
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      const current = await client.query<{ id: string }>('SELECT id FROM firms')
      if (current.rows.length && (current.rows.length !== 1 || current.rows[0].id !== value.firmId)) {
        throw new LocalSetupError('The workspace contains an unrelated firm; refusing to provision.')
      }
      const role = pg.escapeIdentifier(value.role)
      const managementRole = value.managementRole ? pg.escapeIdentifier(value.managementRole) : null
      const existingRole = await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [value.role])
      const existingManagementRole = value.managementRole
        ? await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [value.managementRole])
        : { rowCount: 0 }
      if (current.rows.length && !existingRole.rowCount) throw new LocalSetupError('The workspace runtime role is missing; refusing to recreate it.')
      if (!current.rows.length && existingRole.rowCount) throw new LocalSetupError('The new workspace role already exists; refusing to change it.')
      if (current.rows.length && value.managementRole && !existingManagementRole.rowCount) {
        throw new LocalSetupError('The local client-management role is missing; refusing to recreate it.')
      }
      if (!current.rows.length && existingManagementRole.rowCount) {
        throw new LocalSetupError('The new client-management role already exists; refusing to change it.')
      }
      if (!current.rows.length) {
        await client.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${value.rolePassword}'`)
        await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
        await client.query(`GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(database)} TO ${role}`)
        await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`)
        await client.query(`GRANT EXECUTE ON FUNCTION ledgerops_company_context_claims(), ledgerops_company_scope_allowed(uuid,uuid,boolean), ledgerops_context_key_configured() TO ${role}`)
        await client.query(`GRANT SELECT ON firms, firm_users, firm_memberships, firm_clients, client_memberships TO ${role}`)
        await client.query(`GRANT SELECT, INSERT, UPDATE ON company_ledger_settings TO ${role}`)
        await client.query(`GRANT SELECT, UPDATE ON company_ledger_accounts TO ${role}`)
        await client.query(`GRANT SELECT, INSERT, UPDATE ON company_accounting_periods TO ${role}`)
        await client.query(`GRANT SELECT, INSERT, UPDATE ON company_journal_entries TO ${role}`)
        await client.query(`GRANT SELECT, INSERT, DELETE ON company_journal_lines TO ${role}`)
        await client.query(`GRANT SELECT ON company_transaction_references TO ${role}`)
        await client.query(`GRANT SELECT, INSERT ON company_ledger_audit TO ${role}`)
        if (managementRole && value.managementRolePassword) {
          await client.query(`CREATE ROLE ${managementRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${value.managementRolePassword}'`)
          await client.query(`GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(database)} TO ${managementRole}`)
          await client.query(`GRANT USAGE ON SCHEMA public TO ${managementRole}`)
          await client.query(`GRANT SELECT ON firms, firm_memberships, firm_clients, client_memberships TO ${managementRole}`)
          // Migration 007 locks the firm row; its trigger still makes account_type immutable.
          await client.query(`GRANT UPDATE (account_type) ON firms TO ${managementRole}`)
          await client.query(`GRANT INSERT (id,firm_id,name,contact_name,email,phone,business_type,notes,accounting_software) ON firm_clients TO ${managementRole}`)
          await client.query(`GRANT UPDATE (name,archived,version,contact_name,email,phone,business_type,notes,accounting_software) ON firm_clients TO ${managementRole}`)
          await client.query(`GRANT INSERT ON client_memberships TO ${managementRole}`)
        }
        await client.query('CREATE TABLE user_sessions (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp(6) NOT NULL)')
        await client.query('CREATE INDEX user_sessions_expire ON user_sessions(expire)')
        await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON user_sessions TO ${role}`)
        const key = Buffer.from(value.contextSecret, 'hex')
        await client.query('INSERT INTO ledgerops_context_keys(key_id,key_value) VALUES(1,$1)', [key])
        await client.query("INSERT INTO firms(id,name,account_type) VALUES($1,'Fictional development firm',$2)", [value.firmId, workspace])
        await client.query('INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3)', [value.userId, issuer, value.userId])
        await client.query("INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active')", [value.firmId, value.userId])
        await client.query("INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,'Fictional development company')", [value.companyId, value.firmId])
        await client.query("INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')", [value.firmId, value.companyId, value.userId])
        const token = createCompanyLedgerContextToken({ issuer, subject: value.userId, firmId: value.firmId, userId: value.userId }, value.companyId, key)
        await client.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, token])
        await client.query(`INSERT INTO company_ledger_accounts
          (firm_id,company_id,id,code,name,account_class,created_by,updated_by)
          VALUES($1,$2,$3,'1000','Fictional Cash','asset',$5,$5),
                ($1,$2,$4,'6000','Fictional Expense','expense',$5,$5)`,
        [value.firmId, value.companyId, value.cashId, value.expenseId, value.userId])
        for (const id of [value.cashId, value.expenseId]) {
          await client.query(`INSERT INTO company_ledger_audit
            (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
            VALUES($1,$2,$3,'account',$4,$5,'account.create',NULL,1)`,
          [randomUUID(), value.firmId, value.companyId, id, value.userId])
        }
        await client.query('INSERT INTO company_ledger_settings(firm_id,company_id,created_by,updated_by) VALUES($1,$2,$3,$3)', [value.firmId, value.companyId, value.userId])
        await client.query(`INSERT INTO company_ledger_audit
          (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
          VALUES($1,$2,$3,'settings',$3::uuid::text,$4,'settings.create',NULL,1)`,
        [randomUUID(), value.firmId, value.companyId, value.userId])
        for (let offset = -12; offset <= 24; offset++) {
          const today = new Date()
          const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1))
          const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0))
          const first = start.toISOString().slice(0, 10)
          const last = end.toISOString().slice(0, 10)
          const period = first.slice(0, 7)
          await client.query(`INSERT INTO company_accounting_periods(firm_id,company_id,period_key,period_start,period_end,updated_by)
            VALUES($1,$2,$3,$4,$5,$6)`, [value.firmId, value.companyId, period, first, last, value.userId])
          await client.query(`INSERT INTO company_ledger_audit
            (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
            VALUES($1,$2,$3,'period',$4,$5,'period.create',NULL,1)`,
          [randomUUID(), value.firmId, value.companyId, period, value.userId])
        }
      }
      if (process.env.LEDGEROPS_LOCAL_QUICKBOOKS === 'true') {
        const verifier = localQuickBooksKeyVerifier(Buffer.from(value.contextSecret, 'hex'))
        await client.query(`INSERT INTO ledgerops_local_quickbooks_configuration(singleton,realm_key_verifier)
          VALUES(true,$1) ON CONFLICT(singleton) DO NOTHING`, [verifier])
        const existing = await client.query<{ realm_key_verifier: Buffer }>(
          'SELECT realm_key_verifier FROM ledgerops_local_quickbooks_configuration WHERE singleton=true')
        const stored = existing.rows[0]?.realm_key_verifier
        if (!Buffer.isBuffer(stored) || stored.length !== verifier.length) {
          throw new LocalSetupError('The local QuickBooks key binding is invalid. No configuration was changed.')
        }
        if (!timingSafeEqual(stored, verifier)) {
          const connections = await client.query('SELECT 1 FROM ledgerops_local_quickbooks_connections LIMIT 1')
          if (connections.rowCount) throw new LocalSetupError('Local QuickBooks uses a different workspace key. Disconnect and remove its connections before changing keys.')
          await client.query('UPDATE ledgerops_local_quickbooks_configuration SET realm_key_verifier=$1 WHERE singleton=true', [verifier])
        }
        await client.query(`GRANT SELECT ON ledgerops_local_quickbooks_configuration TO ${role}`)
        await client.query(`GRANT SELECT, INSERT, DELETE ON ledgerops_local_quickbooks_connections TO ${role}`)
        await client.query(`GRANT UPDATE (protected_tokens) ON ledgerops_local_quickbooks_connections TO ${role}`)
        await client.query(`GRANT SELECT, INSERT ON ledgerops_local_quickbooks_review_drafts TO ${role}`)
        await client.query(`GRANT UPDATE (statement_date, statement_balance, checked, version) ON ledgerops_local_quickbooks_review_drafts TO ${role}`)
        await client.query(`GRANT SELECT, INSERT ON ledgerops_local_qb_reconciliation_history, ledgerops_local_qb_review_history TO ${role}`)
        await client.query(`GRANT SELECT, INSERT ON ledgerops_local_statement_imports, ledgerops_local_statement_matches TO ${role}`)
      }
      await client.query(`GRANT INSERT ON company_ledger_accounts TO ${role}`)
      await client.query(`GRANT SELECT ON ledgerops_local_system_accounts TO ${role}`)
      await client.query(`GRANT SELECT, INSERT ON ledgerops_local_journal_validations TO ${role}`)
      await client.query(
        `INSERT INTO ledgerops_local_system_accounts(firm_id,company_id,account_id)
         VALUES($1,$2,$3),($1,$2,$4) ON CONFLICT DO NOTHING`,
        [value.firmId, value.companyId, value.cashId, value.expenseId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  } finally {
    await admin.end()
  }
  return databaseUrl(value.role, value.rolePassword)
}

async function waitForKeycloak() {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const response = await fetch(`${issuer}/.well-known/openid-configuration`)
      if (response.ok && (await response.json() as { issuer?: string }).issuer === issuer) return
    } catch { /* Startup may take time. */ }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new LocalSetupError('Local Keycloak did not become ready on localhost:18080.')
}

async function startKeycloak(value: Settings) {
  const realm = {
    realm: 'ledgerops-local', enabled: true, sslRequired: 'none', registrationAllowed: false,
    clients: [{ clientId: 'ledgerops-local', secret: value.oidcSecret, enabled: true, publicClient: false,
      standardFlowEnabled: true, directAccessGrantsEnabled: false,
      redirectUris: ['http://localhost:5173/api/auth/callback'], webOrigins: ['http://localhost:5173'],
      attributes: { 'pkce.code.challenge.method': 'S256' } }],
    users: [{ id: value.userId, username: 'ledgerops.dev', firstName: 'Fictional', lastName: 'Bookkeeper', email, emailVerified: true, enabled: true,
      credentials: [{ type: 'password', value: value.initialPassword, temporary: false }] }],
  }
  const names = docker(['ps', '-a', '--format', '{{.Names}}']).split(/\r?\n/)
  if (names.includes(keycloak)) {
    const details = JSON.parse(docker(['inspect', keycloak, '--format', '{{json .}}'])) as {
      Config: { Image: string; Labels: Record<string, string> }; State: { Running: boolean }
      HostConfig: { PortBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> }
    }
    const binding = details.HostConfig.PortBindings['8080/tcp']
    if (details.Config.Image !== 'quay.io/keycloak/keycloak:26.3.5' || details.Config.Labels?.['ledgerops.local'] !== 'accounting'
      || binding?.length !== 1 || binding[0].HostIp !== '127.0.0.1' || binding[0].HostPort !== '18080') {
      throw new LocalSetupError('A different container already uses the local identity provider name.')
    }
    if (!details.State.Running) docker(['start', keycloak])
  } else {
    if (workspace === 'bookkeeper') throw new LocalSetupError('The existing local Keycloak container is required for the Bookkeeper workspace.')
    if (!existsSync(realmFile)) writeFileSync(realmFile, JSON.stringify(realm), { mode: 0o600, flag: 'wx' })
    docker(['run', '-d', '--name', keycloak, '--label', 'ledgerops.local=accounting',
      '-p', '127.0.0.1:18080:8080', '--mount', 'type=volume,source=ledgerops-local-keycloak-data,target=/opt/keycloak/data',
      '--mount', `type=bind,source=${realmFile},target=/opt/keycloak/data/import/ledgerops-local-realm.json,readonly`,
      '-e', 'KC_BOOTSTRAP_ADMIN_USERNAME', '-e', 'KC_BOOTSTRAP_ADMIN_PASSWORD',
      'quay.io/keycloak/keycloak:26.3.5', 'start-dev', '--import-realm', '--hostname', 'http://localhost:18080'],
    { ...process.env, KC_BOOTSTRAP_ADMIN_USERNAME: 'ledgerops-local-admin', KC_BOOTSTRAP_ADMIN_PASSWORD: value.adminPassword })
  }
  await waitForKeycloak()
}

async function verifyExistingUser(value: Settings) {
  const tokenResponse = await fetch('http://localhost:18080/realms/master/protocol/openid-connect/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'ledgerops-local-admin', password: value.adminPassword }),
  })
  if (!tokenResponse.ok) throw new LocalSetupError('Unable to authenticate to the local identity provider administrator.')
  const token = await tokenResponse.json() as { access_token?: unknown }
  if (typeof token.access_token !== 'string') throw new LocalSetupError('Local identity provider returned an invalid administrator response.')
  const userUrl = `http://localhost:18080/admin/realms/ledgerops-local/users/${value.userId}`
  const userResponse = await fetch(userUrl, { headers: { Authorization: `Bearer ${token.access_token}` } })
  if (!userResponse.ok) throw new LocalSetupError('Unable to verify the local development user.')
  const user = await userResponse.json() as Record<string, unknown>
  if (user.id !== value.userId || user.username !== 'ledgerops.dev' || user.email !== email || user.emailVerified !== true || user.enabled !== true) {
    throw new LocalSetupError('The local development user does not match the provisioned identity.')
  }
  const clientsResponse = await fetch('http://localhost:18080/admin/realms/ledgerops-local/clients?clientId=ledgerops-local', {
    headers: { Authorization: `Bearer ${token.access_token}` },
  })
  if (!clientsResponse.ok) throw new LocalSetupError('Unable to verify the local identity client.')
  const clients: unknown = await clientsResponse.json()
  if (!Array.isArray(clients) || clients.length !== 1 || typeof clients[0]?.id !== 'string'
    || clients[0].clientId !== 'ledgerops-local' || clients[0].enabled !== true
    || clients[0].publicClient !== false || clients[0].standardFlowEnabled !== true
    || !Array.isArray(clients[0].redirectUris) || !clients[0].redirectUris.includes('http://localhost:5173/api/auth/callback')) {
    throw new LocalSetupError('The existing local identity client configuration does not match the workspace.')
  }
  const secretResponse = await fetch(`http://localhost:18080/admin/realms/ledgerops-local/clients/${encodeURIComponent(clients[0].id)}/client-secret`, {
    headers: { Authorization: `Bearer ${token.access_token}` },
  })
  if (!secretResponse.ok || (await secretResponse.json() as { value?: unknown }).value !== value.oidcSecret) {
    throw new LocalSetupError('The existing local identity client does not match the workspace settings.')
  }
}

async function assertFree(port: number) {
  await new Promise<void>((resolve, reject) => {
    const server = createServer()
    server.once('error', () => reject(new LocalSetupError(`Local port ${port} is already in use; stop the other workspace first.`)))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve()))
  })
}

async function main() {
  localDocker()
  if (process.env.NODE_ENV === 'production' || ['CI', 'GITHUB_ACTIONS', 'RENDER', 'RENDER_SERVICE_ID', 'RENDER_EXTERNAL_URL'].some((name) => process.env[name])
    || process.env.DATABASE_URL) throw new LocalSetupError('Use a fresh development terminal without DATABASE_URL or deployment variables.')
  if (process.env.LEDGEROPS_LOCAL_QUICKBOOKS && process.env.LEDGEROPS_LOCAL_QUICKBOOKS !== 'true') {
    throw new LocalSetupError('Set LEDGEROPS_LOCAL_QUICKBOOKS to true to explicitly enable the local Sandbox, or leave it unset.')
  }
  if (process.env.LEDGEROPS_LOCAL_QUICKBOOKS === 'true') {
    try { localQuickBooksConfig(process.env) } catch {
      throw new LocalSetupError('Local QuickBooks requires Sandbox credentials and the exact localhost callback URI.')
    }
  }
  await assertFree(3001)
  await assertFree(5173)
  if (workspace === 'bookkeeper') {
    const identityFile = path.join(identityDirectory, 'settings.json')
    if (!existsSync(identityFile)) throw new LocalSetupError('The existing local identity settings are required before creating a Bookkeeper workspace.')
    const identity = readSettings(identityFile)
    phase = 'identity provider startup'
    await startKeycloak(identity)
    await verifyExistingUser(identity)
  }
  const { value, created } = settings()
  delete process.env.LEDGEROPS_INITIAL_USER_PASSWORD
  delete process.env.LEDGEROPS_LOCAL_USER_PASSWORD
  if (workspace === 'bookkeeper') {
    const identity = readSettings(path.join(identityDirectory, 'settings.json'))
    if (!value.managementRole || !value.managementRolePassword) {
      throw new LocalSetupError('The Bookkeeper client-management role is missing from its local settings.')
    }
    if (value.userId !== identity.userId || value.oidcSecret !== identity.oidcSecret || value.adminPassword !== identity.adminPassword) {
      throw new LocalSetupError('The Bookkeeper workspace identity does not match the existing local identity.')
    }
  } else {
    phase = 'identity provider startup'
    await startKeycloak(value)
    await verifyExistingUser(value)
  }
  phase = 'database connection'
  const url = await provisionDatabase(value, created)
  const environment: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: 'development', LEDGEROPS_DEV_BYPASS_AUTH: 'false',
    LEDGEROPS_DEV_ACCOUNTING_WORKSPACE: 'true', FRONTEND_URL: 'http://localhost:5173',
    LEDGEROPS_LOCAL_WORKSPACE: workspace,
    OIDC_ISSUER_URL: issuer, OIDC_CLIENT_ID: 'ledgerops-local', OIDC_CLIENT_SECRET: value.oidcSecret,
    AUTH_ALLOWED_EMAILS: email, SESSION_SECRET: value.sessionSecret,
    LEDGEROPS_LEDGER_DATABASE_URL: url, LEDGEROPS_LEDGER_CONTEXT_SECRET: value.contextSecret,
    LEDGEROPS_LOCAL_COMPANY_ID: value.companyId, VITE_API_BASE_URL: '',
  }
  if (value.managementRole && value.managementRolePassword) {
    environment.LEDGEROPS_LOCAL_MANAGEMENT_DATABASE_URL = databaseUrl(value.managementRole, value.managementRolePassword)
  }
  delete environment.LEDGEROPS_LOCAL_USER_PASSWORD
  delete environment.LEDGEROPS_LAYERBASE_DATABASE_URL
  console.log(`Starting local ${workspace === 'bookkeeper' ? 'Bookkeeper' : 'Business'} Workspace. Switch workspaces by stopping this launcher first.`)
  let stopping = false
  let restarting = false
  let backend: ReturnType<typeof spawn>
  const frontendEnvironment = { ...environment }
  delete frontendEnvironment.QUICKBOOKS_CLIENT_ID
  delete frontendEnvironment.QUICKBOOKS_CLIENT_SECRET
  const frontend = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5173', '--strictPort'], { env: frontendEnvironment, stdio: 'inherit' })
  const startBackend = () => {
    backend = spawn(process.execPath, ['--import', 'tsx', 'server/localAccountingServer.ts'], { env: environment, stdio: 'inherit' })
    backend.on('exit', (code) => {
      if (restarting) {
        restarting = false
        startBackend()
        process.send?.({ event: 'backend-restarted' })
      } else if (!stopping) {
        stopping = true
        frontend.kill()
        process.exitCode = code || 1
      }
    })
  }
  startBackend()
  const stop = () => { stopping = true; backend.kill(); frontend.kill() }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object' || !('command' in message)) return
    if (message.command === 'restart-backend' && !stopping && !restarting) { restarting = true; backend.kill() }
    if (message.command === 'stop') { stop(); process.disconnect?.() }
  })
  frontend.on('exit', (code) => {
    if (!stopping) {
      stopping = true
      backend.kill()
      process.exitCode = code || 1
    }
  })
}

main().catch((error: unknown) => {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[A-Z0-9]{5}$/.test(error.code)
    ? ` (database code ${error.code})` : ''
  console.error(error instanceof LocalSetupError ? error.message : `Local accounting setup failed during ${phase}${code}; details and secrets are suppressed.`)
  process.exitCode = 1
})
