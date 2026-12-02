import 'dotenv/config'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import {
  COMPANY_LEDGER_CONTEXT_SETTING,
  companyLedgerContextSecret,
  createCompanyLedgerContextToken,
} from '../server/companyLedgerContext.js'
import { assertCompanyLedgerRuntimeRole, companyLedgerDatabaseUrl } from '../server/companyLedgerDatabase.js'

let pool: pg.Pool | undefined
try {
  pool = new pg.Pool({ connectionString: companyLedgerDatabaseUrl(), max: 1 })
  const client = await pool.connect()
  try {
    await assertCompanyLedgerRuntimeRole(client)
    const secret = companyLedgerContextSecret()
    const firmId = randomUUID()
    const userId = randomUUID()
    const companyId = randomUUID()
    const ticket = createCompanyLedgerContextToken({
      issuer: 'https://ledgerops-runtime-check.invalid',
      subject: randomUUID(),
      firmId,
      userId,
    }, companyId, secret)
    await client.query('BEGIN')
    let transactionOpen = true
    try {
      await client.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, ticket])
      const verified = await client.query<{ claims: Record<string, unknown> | null }>(
        'SELECT ledgerops_company_context_claims() AS claims',
      )
      if (verified.rows[0]?.claims?.firmId !== firmId
        || verified.rows[0]?.claims?.userId !== userId
        || verified.rows[0]?.claims?.companyId !== companyId) {
        throw new Error('Configured server and database context keys do not match.')
      }
      await client.query('ROLLBACK')
      transactionOpen = false
    } finally {
      if (transactionOpen) await client.query('ROLLBACK')
    }
  } finally {
    client.release()
  }
  console.info('Company ledger runtime role, forced tenant policies, posting lock, and signed context key passed verification.')
} catch (error) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? ` (database code ${error.code})`
    : ''
  console.error(`Company ledger runtime role verification failed${code}. No credentials or connection details were displayed.`)
  process.exitCode = 1
} finally {
  await pool?.end()
}
