import express from 'express'
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { createLocalOidcProvider } from './oidc.js'
import { PostgresFirmStore } from './firmStore.js'
import { createPostgresSessionStore } from './sessionStore.js'
import { PostgresCompanyLedgerService } from './companyLedgerService.js'
import { assertCompanyLedgerRuntimeRole, companyLedgerDatabaseUrl } from './companyLedgerDatabase.js'
import { COMPANY_LEDGER_CONTEXT_SETTING, companyLedgerContextSecret, createCompanyLedgerContextToken } from './companyLedgerContext.js'
import { PostgresLocalClientManagementStore } from './localClientManagement.js'
import { assertLocalQuickBooksStore, LocalQuickBooksService, localQuickBooksConfig } from './localQuickBooks.js'
import { windowsUserTokenProtection } from './localQuickBooksTokenProtection.js'
import { localWorkspace, matchesLocalWorkspaceUrl } from '../scripts/local-workspace-target.js'
import { protectLocalhostCallbackPort } from '../scripts/local-sandbox-loopback.js'
import * as quickbooks from './quickbooks.js'

async function main() {
  const env = process.env
  const markers = ['CI', 'GITHUB_ACTIONS', 'GITHUB_PAGES', 'RENDER', 'RENDER_SERVICE_ID', 'RENDER_EXTERNAL_URL']
  if (env.NODE_ENV !== 'development' || markers.some((name) => env[name])
    || env.LEDGEROPS_DEV_BYPASS_AUTH === 'true'
    || env.FRONTEND_URL !== 'http://localhost:5173'
    || env.OIDC_ISSUER_URL !== 'http://localhost:18080/realms/ledgerops-local'
    || env.DATABASE_URL) {
    throw new Error('Local accounting server requires its isolated localhost development configuration.')
  }
  const url = companyLedgerDatabaseUrl()
  const workspace = localWorkspace(env.LEDGEROPS_LOCAL_WORKSPACE)
  if (!matchesLocalWorkspaceUrl(url, workspace, 'ledger')) {
    throw new Error('Local accounting server requires the restricted local workspace database role.')
  }
  const companyId = env.LEDGEROPS_LOCAL_COMPANY_ID
  if (!companyId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(companyId)) {
    throw new Error('Local fictional company is not configured.')
  }
  const config = loadConfig(env)
  if (config.missing.length || !config.oidc || config.app.production || config.app.devBypassAuth) {
    throw new Error(`Local authentication is not configured: ${config.missing.join(', ')}`)
  }
  const secret = companyLedgerContextSecret()
  const pool = new pg.Pool({ connectionString: url, max: 1 })
  try {
    const client = await pool.connect()
    try {
      await assertCompanyLedgerRuntimeRole(client, { localAccountManagement: true })
      const identity = { issuer: config.oidc.issuerUrl, subject: randomUUID(), firmId: randomUUID(), userId: randomUUID() }
      const token = createCompanyLedgerContextToken(identity, companyId, secret)
      await client.query('BEGIN')
      try {
        await client.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, token])
        const verified = await client.query<{ claims: { companyId?: string } | null }>('SELECT ledgerops_company_context_claims() AS claims')
        if (verified.rows[0]?.claims?.companyId !== companyId) throw new Error('Local ledger signing key does not match the database.')
      } finally {
        await client.query('ROLLBACK')
      }
    } finally {
      client.release()
    }
  } finally {
    await pool.end()
  }
  const service = new PostgresCompanyLedgerService(url, () => new Date(), secret, true)
  let localClientManagement: PostgresLocalClientManagementStore | undefined
  const managementUrl = env.LEDGEROPS_LOCAL_MANAGEMENT_DATABASE_URL
  if (managementUrl) {
    if (!matchesLocalWorkspaceUrl(managementUrl, workspace, 'management')) {
      throw new Error('Local client management requires its restricted localhost database role.')
    }
    localClientManagement = new PostgresLocalClientManagementStore(managementUrl)
    await localClientManagement.verifyRole()
  }
  let localQuickBooks: LocalQuickBooksService | undefined
  let closeCallbackPort: (() => void) | undefined
  const cleanup = async () => {
    closeCallbackPort?.()
    const results = await Promise.allSettled([
      service.close(), ...(localClientManagement ? [localClientManagement.close()] : []),
      ...(localQuickBooks ? [localQuickBooks.close()] : []),
    ])
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason), 'Local accounting startup cleanup failed.')
  }
  try {
    if (env.LEDGEROPS_LOCAL_QUICKBOOKS === 'true') {
      if (process.platform !== 'win32' || !localClientManagement) {
        throw new Error('Local QuickBooks requires Windows and local client management.')
      }
      const config = localQuickBooksConfig(env)
      const check = new pg.Pool({ connectionString: url, max: 1 })
      try {
        await assertLocalQuickBooksStore(check, secret)
      } finally { await check.end() }
      localQuickBooks = new LocalQuickBooksService(url, secret, localClientManagement, windowsUserTokenProtection, config)
      closeCallbackPort = await protectLocalhostCallbackPort(5173)
    } else if (env.LEDGEROPS_LOCAL_QUICKBOOKS) {
      throw new Error('Invalid local QuickBooks opt-in.')
    }
    const app = express()
    app.use('/api/quickbooks', (_request, response) => response.status(404).json({ error: 'Unavailable in local accounting development.' }))
    app.use(createApp({
      config: config.app,
      quickbooks,
      authProvider: createLocalOidcProvider(config.oidc),
      sessionStore: createPostgresSessionStore(url, { precreated: true, redactErrors: true }),
      firmStore: new PostgresFirmStore(url),
      localLedger: { service, companyId },
      ...(localClientManagement ? { localClientManagement: { store: localClientManagement, service } } : {}),
      ...(localQuickBooks ? { localQuickBooks } : {}),
    }))
    const listener = app.listen(3001, '127.0.0.1', () => console.log('Local accounting API listening on 127.0.0.1:3001.'))
    listener.once('error', () => {
      console.error('Local accounting API could not bind its loopback port.')
      process.exitCode = 1
      void cleanup().catch(() => console.error('Local accounting startup cleanup failed; details suppressed.'))
    })
  } catch (error) {
    try { await cleanup() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Local accounting startup cleanup failed.')
    }
    throw error
  }
}

main().catch(() => {
  console.error('Local accounting server failed its startup checks; connection details and secrets are suppressed.')
  process.exitCode = 1
})
