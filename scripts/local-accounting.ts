import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import { migrations, runMigrations } from '../server/migrations.js'
import { localAccountingMigration } from '../server/localAccountingMigration.js'
import { localJournalMigration } from '../server/localJournalMigration.js'
import { localJournalAuditMigration } from '../server/localJournalAuditMigration.js'
import { COMPANY_LEDGER_CONTEXT_SETTING, createCompanyLedgerContextToken } from '../server/companyLedgerContext.js'

type Settings = {
  role: string
  rolePassword: string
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
const directory = path.join(process.env.LOCALAPPDATA || '', 'LedgerOps', 'accounting-dev')
const settingsFile = path.join(directory, 'settings.json')
const realmFile = path.join(directory, 'ledgerops-local-realm.json')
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

function settings(): Settings {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (existsSync(settingsFile)) {
    const value = JSON.parse(readFileSync(settingsFile, 'utf8')) as Settings
    const secrets = [value.rolePassword, value.sessionSecret, value.contextSecret, value.oidcSecret, value.adminPassword, value.initialPassword]
    const ids = [value.firmId, value.companyId, value.userId, value.cashId, value.expenseId]
    if (!/^ledgerops_workspace_[a-f0-9]{12}$/.test(value.role)
      || secrets.some((item) => typeof item !== 'string' || !/^[a-f0-9]{64}$/.test(item))
      || ids.some((item) => typeof item !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item))) {
      throw new LocalSetupError('The local settings file is invalid. No settings were changed.')
    }
    return value
  }
  const value: Settings = {
    role: `ledgerops_workspace_${randomBytes(6).toString('hex')}`,
    rolePassword: random(), sessionSecret: random(), contextSecret: random(), oidcSecret: random(),
    adminPassword: random(), initialPassword: random(),
    firmId: randomUUID(), companyId: randomUUID(), userId: randomUUID(), cashId: randomUUID(), expenseId: randomUUID(),
  }
  writeFileSync(settingsFile, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  return value
}

function databaseUrl(user: string, password: string) {
  const url = new URL('postgresql://127.0.0.1:55432/ledgerops_workspace_dev')
  url.username = user
  url.password = password
  return url.toString()
}

async function provisionDatabase(value: Settings) {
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
  const admin = new pg.Pool({ connectionString: databaseUrl(adminUser, adminPassword), max: 1 })
  try {
    const check = await admin.query<{ db: string; major: number }>("SELECT current_database() AS db, current_setting('server_version_num')::int / 10000 AS major")
    if (check.rows[0]?.db !== 'ledgerops_workspace_dev' || check.rows[0].major !== 18) throw new LocalSetupError('Unexpected PostgreSQL workspace target.')
    phase = 'database migrations'
    try {
      await runMigrations(admin, [...migrations, localAccountingMigration, localJournalMigration, localJournalAuditMigration])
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
      const existingRole = await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [value.role])
      if (current.rows.length && !existingRole.rowCount) throw new LocalSetupError('The workspace runtime role is missing; refusing to recreate it.')
      if (!current.rows.length && existingRole.rowCount) throw new LocalSetupError('The new workspace role already exists; refusing to change it.')
      if (!current.rows.length) {
        await client.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${value.rolePassword}'`)
        await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
        await client.query(`GRANT CONNECT ON DATABASE ledgerops_workspace_dev TO ${role}`)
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
        await client.query('CREATE TABLE user_sessions (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp(6) NOT NULL)')
        await client.query('CREATE INDEX user_sessions_expire ON user_sessions(expire)')
        await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON user_sessions TO ${role}`)
        const key = Buffer.from(value.contextSecret, 'hex')
        await client.query('INSERT INTO ledgerops_context_keys(key_id,key_value) VALUES(1,$1)', [key])
        await client.query("INSERT INTO firms(id,name,account_type) VALUES($1,'Fictional development firm','business')", [value.firmId])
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
  if (!existsSync(realmFile)) writeFileSync(realmFile, JSON.stringify(realm), { mode: 0o600, flag: 'wx' })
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
    docker(['run', '-d', '--name', keycloak, '--label', 'ledgerops.local=accounting',
      '-p', '127.0.0.1:18080:8080', '--mount', 'type=volume,source=ledgerops-local-keycloak-data,target=/opt/keycloak/data',
      '--mount', `type=bind,source=${realmFile},target=/opt/keycloak/data/import/ledgerops-local-realm.json,readonly`,
      '-e', 'KC_BOOTSTRAP_ADMIN_USERNAME', '-e', 'KC_BOOTSTRAP_ADMIN_PASSWORD',
      'quay.io/keycloak/keycloak:26.3.5', 'start-dev', '--import-realm', '--hostname', 'http://localhost:18080'],
    { ...process.env, KC_BOOTSTRAP_ADMIN_USERNAME: 'ledgerops-local-admin', KC_BOOTSTRAP_ADMIN_PASSWORD: value.adminPassword })
  }
  await waitForKeycloak()
}

async function setUserPassword(value: Settings, password: string) {
  if (password.length < 12) throw new LocalSetupError('Choose a local development password of at least 12 characters.')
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
  if (!user.firstName || !user.lastName) {
    const updated = await fetch(userUrl, {
      method: 'PUT', headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...user, firstName: 'Fictional', lastName: 'Bookkeeper' }),
    })
    if (!updated.ok) throw new LocalSetupError('Unable to complete the local fictional user profile.')
  }
  const response = await fetch(`${userUrl}/reset-password`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'password', value: password, temporary: false }),
  })
  if (!response.ok) throw new LocalSetupError('Unable to set the local development user password.')
}

async function main() {
  localDocker()
  if (process.env.NODE_ENV === 'production' || ['CI', 'GITHUB_ACTIONS', 'RENDER', 'RENDER_SERVICE_ID', 'RENDER_EXTERNAL_URL'].some((name) => process.env[name])
    || process.env.DATABASE_URL) throw new LocalSetupError('Use a fresh development terminal without DATABASE_URL or deployment variables.')
  const password = process.env.LEDGEROPS_LOCAL_USER_PASSWORD
  if (!password || password.length < 12) throw new LocalSetupError('A local user password of at least 12 characters is required.')
  delete process.env.LEDGEROPS_LOCAL_USER_PASSWORD
  const value = settings()
  phase = 'database connection'
  const url = await provisionDatabase(value)
  phase = 'identity provider startup'
  await startKeycloak(value)
  phase = 'identity provider user setup'
  await setUserPassword(value, password)
  const environment: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: 'development', LEDGEROPS_DEV_BYPASS_AUTH: 'false',
    LEDGEROPS_DEV_ACCOUNTING_WORKSPACE: 'true', FRONTEND_URL: 'http://localhost:5173',
    OIDC_ISSUER_URL: issuer, OIDC_CLIENT_ID: 'ledgerops-local', OIDC_CLIENT_SECRET: value.oidcSecret,
    AUTH_ALLOWED_EMAILS: email, SESSION_SECRET: value.sessionSecret,
    LEDGEROPS_LEDGER_DATABASE_URL: url, LEDGEROPS_LEDGER_CONTEXT_SECRET: value.contextSecret,
    LEDGEROPS_LOCAL_COMPANY_ID: value.companyId, VITE_API_BASE_URL: '',
  }
  delete environment.LEDGEROPS_LOCAL_USER_PASSWORD
  let stopping = false
  let restarting = false
  let backend: ReturnType<typeof spawn>
  const frontend = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5173', '--strictPort'], { env: environment, stdio: 'inherit' })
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
