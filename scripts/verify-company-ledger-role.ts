import 'dotenv/config'
import pg from 'pg'
import { assertCompanyLedgerRuntimeRole, companyLedgerDatabaseUrl } from '../server/companyLedgerDatabase.js'

let pool: pg.Pool | undefined
try {
  pool = new pg.Pool({ connectionString: companyLedgerDatabaseUrl(), max: 1 })
  const client = await pool.connect()
  try {
    await assertCompanyLedgerRuntimeRole(client)
  } finally {
    client.release()
  }
  console.info('Company ledger runtime role passed least-privilege and posting-lock checks.')
} catch (error) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? ` (database code ${error.code})`
    : ''
  console.error(`Company ledger runtime role verification failed${code}. No credentials or connection details were displayed.`)
  process.exitCode = 1
} finally {
  await pool?.end()
}
