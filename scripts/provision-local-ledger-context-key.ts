import 'dotenv/config'
import pg from 'pg'
import {
  COMPANY_LEDGER_CONTEXT_SECRET_ENV,
  companyLedgerContextSecret,
} from '../server/companyLedgerContext.js'

const migrationUrlName = 'LEDGEROPS_LEDGER_MIGRATION_DATABASE_URL'

function localTestDatabaseUrl() {
  const value = process.env[migrationUrlName]?.trim()
  if (!value) throw new Error(`${migrationUrlName} is required.`)
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${migrationUrlName} must be a PostgreSQL test database URL.`)
  }
  const host = url.hostname.toLowerCase()
  const database = decodeURIComponent(url.pathname.replace(/^\//, '')).toLowerCase()
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !url.username
    || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)
    || !/(^|[_-])test([_-]|$)/.test(database)) {
    throw new Error(`${migrationUrlName} must target a local database with "test" in its name.`)
  }
  return value
}

let pool: pg.Pool | undefined
try {
  const url = localTestDatabaseUrl()
  const key = companyLedgerContextSecret()
  pool = new pg.Pool({ connectionString: url, max: 1 })
  const client = await pool.connect()
  try {
    await client.query(
      `INSERT INTO ledgerops_context_keys(key_id,key_value)
       VALUES(1,$1)
       ON CONFLICT (key_id) DO UPDATE SET key_value=EXCLUDED.key_value,updated_at=now()`,
      [key],
    )
  } finally {
    client.release()
  }
  console.info(`Local ledger context key configured. ${COMPANY_LEDGER_CONTEXT_SECRET_ENV} and database key are not displayed.`)
} catch (error) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? ` (database code ${error.code})`
    : ''
  console.error(`Local ledger context key provisioning failed${code}. No credentials or key material were displayed.`)
  process.exitCode = 1
} finally {
  await pool?.end()
}
