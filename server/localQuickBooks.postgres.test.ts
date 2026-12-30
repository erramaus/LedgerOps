import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import pg from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCompanyLedgerContextToken, COMPANY_LEDGER_CONTEXT_SETTING } from './companyLedgerContext.js'
import { PostgresLocalClientManagementStore } from './localClientManagement.js'
import { localAccountingMigration } from './localAccountingMigration.js'
import { localJournalMigration } from './localJournalMigration.js'
import { localJournalAuditMigration } from './localJournalAuditMigration.js'
import { localClientManagementMigration } from './localClientManagementMigration.js'
import { localQuickBooksMigration } from './localQuickBooksMigration.js'
import { localQuickBooksReviewMigration } from './localQuickBooksReviewMigration.js'
import { localQuickBooksHistoryMigration } from './localQuickBooksHistoryMigration.js'
import { localStatementImportMigration } from './localStatementImportMigration.js'
import { assertLocalQuickBooksStore, localQuickBooksKeyVerifier, LocalQuickBooksService } from './localQuickBooks.js'
import { windowsUserTokenProtection, type LocalQuickBooksTokenProtection } from './localQuickBooksTokenProtection.js'
import { migrations, runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
if (!database.ok && process.env.LEDGEROPS_REQUIRE_POSTGRES === 'true') {
  throw new Error(`Local QuickBooks PostgreSQL tests cannot run: ${database.reason}`)
}

let schema: IsolatedSchema | undefined
let admin: pg.Pool | undefined
let store: PostgresLocalClientManagementStore | undefined
let service: LocalQuickBooksService | undefined
const roles: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await service?.close()
  await store?.close()
  await admin?.end()
  if (schema) {
    const cleanup = new pg.Pool({ connectionString: schema.url, max: 1 })
    try {
      for (const role of roles) {
        await cleanup.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
        await cleanup.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
      }
    } finally { await cleanup.end() }
    await schema.cleanup()
  }
  roles.length = 0
  service = undefined
  store = undefined
  admin = undefined
  schema = undefined
})

describe.skipIf(!database.ok)('local QuickBooks PostgreSQL isolation', () => {
  it('isolates two Sandbox connections across restart, refresh, authorization changes, and revocation', async () => {
    if (!database.ok) throw new Error(database.reason)
    schema = await createIsolatedSchema(database.url)
    admin = new pg.Pool({ connectionString: schema.url, max: 1 })
    await runMigrations(admin, [...migrations, localAccountingMigration, localJournalMigration, localJournalAuditMigration, localClientManagementMigration, localQuickBooksMigration, localQuickBooksReviewMigration, localQuickBooksHistoryMigration, localStatementImportMigration])
    const makeRole = async (prefix: string) => {
      const role = `${prefix}_${randomBytes(6).toString('hex')}`
      const password = randomBytes(32).toString('hex')
      roles.push(role)
      await admin!.query(`CREATE ROLE ${pg.escapeIdentifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${password}'`)
      await admin!.query(`GRANT USAGE ON SCHEMA ${pg.escapeIdentifier(schema!.schema)} TO ${pg.escapeIdentifier(role)}`)
      const url = new URL(schema!.url)
      url.username = role
      url.password = password
      return { role: pg.escapeIdentifier(role), url: url.toString() }
    }
    const ledger = await makeRole('ledgerops_workspace')
    const manager = await makeRole('ledgerops_management')
    await admin.query(`GRANT SELECT, INSERT, DELETE ON ledgerops_local_quickbooks_connections TO ${ledger.role}`)
    await admin.query(`GRANT UPDATE (protected_tokens) ON ledgerops_local_quickbooks_connections TO ${ledger.role}`)
    await admin.query(`GRANT SELECT, INSERT ON ledgerops_local_quickbooks_review_drafts TO ${ledger.role}`)
    await admin.query(`GRANT UPDATE (statement_date, statement_balance, checked, version) ON ledgerops_local_quickbooks_review_drafts TO ${ledger.role}`)
    await admin.query(`GRANT SELECT, INSERT ON ledgerops_local_qb_reconciliation_history, ledgerops_local_qb_review_history TO ${ledger.role}`)
    await admin.query(`GRANT SELECT, INSERT ON ledgerops_local_statement_imports, ledgerops_local_statement_matches TO ${ledger.role}`)
    await admin.query(`GRANT SELECT ON ledgerops_local_quickbooks_configuration TO ${ledger.role}`)
    await admin.query(`GRANT EXECUTE ON FUNCTION ledgerops_company_scope_allowed(uuid,uuid,boolean) TO ${ledger.role}`)
    await admin.query(`GRANT EXECUTE ON FUNCTION ledgerops_company_context_claims() TO ${ledger.role}`)
    await admin.query(`GRANT SELECT ON firms, firm_memberships, firm_clients, client_memberships TO ${manager.role}`)
    const secret = randomBytes(32)
    await admin.query('INSERT INTO ledgerops_local_quickbooks_configuration(singleton,realm_key_verifier) VALUES(true,$1)', [localQuickBooksKeyVerifier(secret)])
    const startupCheck = new pg.Pool({ connectionString: ledger.url, max: 1 })
    try {
      await assertLocalQuickBooksStore(startupCheck, secret)
      await admin.query('CREATE POLICY unexpected_review_access ON ledgerops_local_quickbooks_review_drafts USING (true)')
      await expect(assertLocalQuickBooksStore(startupCheck, secret)).rejects.toThrow('review storage')
      await admin.query('DROP POLICY unexpected_review_access ON ledgerops_local_quickbooks_review_drafts')
      await admin.query(`GRANT UPDATE ON ledgerops_local_qb_review_history TO ${ledger.role}`)
      await expect(assertLocalQuickBooksStore(startupCheck, secret)).rejects.toThrow('history storage')
      await admin.query(`REVOKE UPDATE ON ledgerops_local_qb_review_history FROM ${ledger.role}`)
      await admin.query(`GRANT UPDATE ON ledgerops_local_statement_imports TO ${ledger.role}`)
      await expect(assertLocalQuickBooksStore(startupCheck, secret)).rejects.toThrow('history storage')
      await admin.query(`REVOKE UPDATE ON ledgerops_local_statement_imports FROM ${ledger.role}`)
      await admin.query('ALTER TABLE ledgerops_local_qb_review_history DISABLE TRIGGER local_qb_review_history_actor')
      await expect(assertLocalQuickBooksStore(startupCheck, secret)).rejects.toThrow('history storage')
      await admin.query('ALTER TABLE ledgerops_local_qb_review_history ENABLE TRIGGER local_qb_review_history_actor')
      await expect(assertLocalQuickBooksStore(startupCheck, randomBytes(32))).rejects.toThrow('key binding')
      await admin.query(`GRANT UPDATE (realm_key_verifier) ON ledgerops_local_quickbooks_configuration TO ${ledger.role}`)
      await expect(assertLocalQuickBooksStore(startupCheck, secret)).rejects.toThrow('configuration privileges')
      await admin.query(`REVOKE UPDATE (realm_key_verifier) ON ledgerops_local_quickbooks_configuration FROM ${ledger.role}`)
      await admin.query('CREATE POLICY unexpected_access ON ledgerops_local_quickbooks_connections USING (true)')
      await expect(assertLocalQuickBooksStore(startupCheck, secret)).rejects.toThrow('isolation requirements')
      await admin.query('DROP POLICY unexpected_access ON ledgerops_local_quickbooks_connections')
      await admin.query('ALTER TABLE ledgerops_local_quickbooks_connections DROP CONSTRAINT ledgerops_local_quickbooks_connections_realm_fingerprint_key')
      await expect(assertLocalQuickBooksStore(startupCheck, secret)).rejects.toThrow('isolation requirements')
      await admin.query('ALTER TABLE ledgerops_local_quickbooks_connections ADD CONSTRAINT ledgerops_local_quickbooks_connections_realm_fingerprint_key UNIQUE(realm_fingerprint)')
    } finally { await startupCheck.end() }
    await admin.query('INSERT INTO ledgerops_context_keys(key_id,key_value) VALUES(1,$1)', [secret])
    const firmId = randomUUID()
    const userId = randomUUID()
    const otherUserId = randomUUID()
    const a = randomUUID()
    const b = randomUUID()
    const actor = { firmId, userId, issuer: 'https://issuer.example.invalid', subject: 'fictional-owner' }
    const otherActor = { ...actor, userId: otherUserId, subject: 'fictional-other' }
    await admin.query("INSERT INTO firms(id,name,account_type) VALUES($1,'Fictional firm','bookkeeper')", [firmId])
    await admin.query('INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3),($4,$2,$5)',
      [userId, actor.issuer, actor.subject, otherUserId, otherActor.subject])
    await admin.query("INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active')", [firmId, userId])
    await admin.query("INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$3,'Fictional A'),($2,$3,'Fictional B')", [a, b, firmId])
    await admin.query("INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$4,'active'),($1,$3,$4,'active')", [firmId, a, b, userId])
    store = new PostgresLocalClientManagementStore(manager.url)

    let time = Date.now()
    let refreshes = 0
    let exchanges = 0
    let rejectSandboxCompany = false
    let companyResponse: unknown
    let rejectExchange = false
    let rejectProtection = false
    let invalidIdentity: 'none' | 'missing-id-token' | 'missing-realm' | 'wrong-realm' | 'conflicting-realms' | 'wrong-nonce' | 'bad-signature' | 'wrong-issuer' | 'wrong-audience' | 'expired' = 'none'
    let revocations = 0
    let failRefresh = false
    let revokeFails = false
    let failQuery = false
    let failReport = false
    let malformedQuery = false
    let omitExpenseAccount = false
    let omitAccountCurrency = false
    let reviewFixtures = false
    let sourceVersion = '0'
    let sourceContent = 'Original'
    let missingVersion = false
    let inconsistentCount = false
    let reviewCountCalls = 0
    const used: string[] = []
    const reportQueries: string[] = []
    const state = 'a'.repeat(64)
    const nonce = 'b'.repeat(64)
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const idToken = (realm: string) => {
      const now = Math.floor(Date.now() / 1000)
      const claims: Record<string, unknown> = {
        iss: invalidIdentity === 'wrong-issuer' ? 'https://issuer.example.invalid' : 'https://oauth.platform.intuit.com/op/v1',
        aud: invalidIdentity === 'wrong-audience' ? 'other-client' : 'fictional-client',
        sub: 'fictional-subject', iat: now, exp: invalidIdentity === 'expired' ? now - 60 : now + 600,
        nonce: invalidIdentity === 'wrong-nonce' ? 'wrong-nonce' : nonce,
      }
      if (invalidIdentity !== 'missing-realm') claims.realmid = invalidIdentity === 'wrong-realm' ? '999' : realm
      if (invalidIdentity === 'conflicting-realms') claims.realmId = '999'
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fictional-key' })).toString('base64url')
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
      const data = `${header}.${payload}`
      const signature = sign('RSA-SHA256', Buffer.from(data), invalidIdentity === 'bad-signature' ? otherKeys.privateKey : keys.privateKey).toString('base64url')
      return `${data}.${signature}`
    }
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      if (url.href === 'https://oauth.platform.intuit.com/op/v1/jwks') {
        return Response.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'fictional-key', alg: 'RS256', use: 'sig' }] })
      }
      if (url.href === 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer') {
        const body = new URLSearchParams(String(init?.body))
        if (body.get('grant_type') === 'authorization_code') {
          exchanges++
          if (rejectExchange) return new Response('fictional-secret fictional-code-b', { status: 401 })
          const label = body.get('code') === 'fictional-code-a' ? 'a' : 'b'
          return Response.json({ access_token: `fictional-access-${label}`, refresh_token: `fictional-refresh-${label}`, expires_in: 3600,
            token_type: 'bearer', ...(invalidIdentity === 'missing-id-token' ? {} : { id_token: idToken(label === 'a' ? '111' : '222') }) })
        }
        if (failRefresh) throw new Error('Fictional network failure.')
        const token = body.get('refresh_token')
        expect(token).toBe(refreshes === 0 ? 'fictional-refresh-a' : `fictional-refresh-a-new${refreshes}`)
        refreshes++
        return Response.json({ access_token: `fictional-access-a-new${refreshes}`, refresh_token: `fictional-refresh-a-new${refreshes}`, expires_in: 3600 })
      }
      if (url.href === 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke') {
        revocations++
        return new Response(null, { status: revokeFails ? 503 : 200 })
      }
      if (url.origin !== 'https://sandbox-quickbooks.api.intuit.com') throw new Error('Unexpected non-Sandbox request.')
      if (init?.method && init.method !== 'GET') throw new Error('Unexpected QuickBooks write request.')
      const authorization = new Headers(init?.headers).get('authorization')
      if (url.pathname.includes('/companyinfo/')) {
        const realm = url.pathname.split('/').at(-1)
        if (rejectSandboxCompany) return new Response(null, { status: 404 })
        if (authorization !== (realm === '111' ? 'Bearer fictional-access-a' : realm === '222' ? 'Bearer fictional-access-b' : 'no-token-for-realm')) {
          return new Response(null, { status: 403 })
        }
        if (companyResponse !== undefined) return Response.json(companyResponse)
        return Response.json({ CompanyInfo: { Id: '1', CompanyName: 'Fictional Sandbox' } })
      }
      if (url.pathname.endsWith('/query')) {
        used.push(`${url.pathname}:${authorization}`)
        if (failQuery) { failQuery = false; return new Response(null, { status: 503 }) }
        if (url.searchParams.get('query') === "SELECT * FROM Account WHERE Id = 'bank-1'") {
          return Response.json({ QueryResponse: { Account: [{ Id: 'bank-1', AccountType: 'Bank',
            ...(omitAccountCurrency ? {} : { CurrencyRef: { value: 'USD' } }) }] } })
        }
        if (url.searchParams.get('query') === "SELECT * FROM Purchase WHERE Id = 'txn-1'") {
          return Response.json({ QueryResponse: { Purchase: [{ Id: 'txn-1', TxnDate: '2026-01-15', TotalAmt: 20,
            AccountRef: { value: 'bank-1' }, CurrencyRef: { value: 'USD' } }] } })
        }
        if (url.searchParams.get('query') === "SELECT * FROM Purchase WHERE Id = 'wrong-account'") {
          return Response.json({ QueryResponse: { Purchase: [{ Id: 'wrong-account', TxnDate: '2026-01-15', TotalAmt: 20,
            AccountRef: { value: 'different-account' }, CurrencyRef: { value: 'USD' } }] } })
        }
        const entity = url.searchParams.get('query')?.split(' ')[3]
        if (url.searchParams.get('query')?.startsWith('SELECT COUNT(*)')) {
          const count = inconsistentCount && ++reviewCountCalls % 2 === 0 ? 2 : 1
          return Response.json({ QueryResponse: { totalCount: count } })
        }
        if (malformedQuery) return Response.json({ QueryResponse: { [entity!]: [{}] } })
        return Response.json({ QueryResponse: { [entity!]: [{
          Id: url.pathname.includes('/111/') ? 'a-record' : 'b-record',
          ...(reviewFixtures && !missingVersion ? { SyncToken: sourceVersion } : {}),
          ...(reviewFixtures ? { PrivateNote: sourceContent } : {}),
          ...(entity === 'Account' ? { CurrentBalance: 125, CurrencyRef: { value: 'USD' }, Active: true, AccountType: 'Bank' } : {}),
          ...(entity === 'Purchase' ? { EntityRef: { name: 'Fictional Vendor' }, AccountRef: { value: 'bank-1' },
            Line: [{ DetailType: 'AccountBasedExpenseLineDetail', Amount: 20, Description: 'Supplies',
              AccountBasedExpenseLineDetail: omitExpenseAccount ? {} : { AccountRef: { value: 'expense-1', name: 'Uncategorized Expense' } } }] } : {}),
          ...(entity === 'Invoice' ? { CustomerRef: { name: 'Fictional Customer' }, DueDate: '2026-02-01', TotalAmt: 120, Balance: 40 } : {}),
        }] } })
      }
      if (url.pathname.includes('/reports/')) {
        used.push(`${url.pathname}:${authorization}`)
        reportQueries.push(url.searchParams.toString())
        if (failReport) { failReport = false; return new Response(null, { status: 503 }) }
        if (reviewFixtures) {
          const end = url.searchParams.get('end_date')
          const start = url.searchParams.get('start_date')
          const row = (label: string, value: string) => ({ ColData: [{ value: label }, { value }] })
          const section = (name: string, total: string, label: string) => ({
            Header: { ColData: [{ value: name }] }, Rows: { Row: [row(label, total)] },
            Summary: { ColData: [{ value: `Total ${name}` }, { value: total }] },
          })
          const rows = url.pathname.endsWith('/ProfitAndLoss')
            ? [section('Income', '100.00', 'Sales'), row('Gross Profit', '100.00'), row('Net Operating Income', '100.00'), row('Net Income', '100.00')]
            : [section('Assets', '100.00', 'Cash'), row('Total Liabilities and Equity', '100.00')]
          return Response.json({ Header: { StartPeriod: start, EndPeriod: end, Currency: 'USD', ReportBasis: 'Accrual' },
            Columns: { Column: [{ ColType: 'Account' }, { ColType: 'Money' }] }, Rows: { Row: rows } })
        }
        return Response.json({ Header: { ReportName: url.pathname.includes('/111/') ? 'A report' : 'B report' },
          Columns: { Column: [] }, Rows: { Row: [] } })
      }
      throw new Error('Unexpected mocked request.')
    }
    const mockProtection: LocalQuickBooksTokenProtection = {
      protect: async (bytes) => Buffer.from(bytes.toString('base64')),
      unprotect: async (bytes) => Buffer.from(bytes.toString(), 'base64'),
    }
    const underlyingProtection = process.platform === 'win32' ? windowsUserTokenProtection : mockProtection
    const protection: LocalQuickBooksTokenProtection = {
      protect: async (bytes) => {
        if (rejectProtection) throw new Error('fictional-secret fictional-code-b fictional-refresh-b')
        return underlyingProtection.protect(bytes)
      },
      unprotect: (bytes) => underlyingProtection.unprotect(bytes),
    }
    const createService = () => new LocalQuickBooksService(ledger.url, secret, store!, protection,
      { clientId: 'fictional-client', clientSecret: 'fictional-secret' }, mockFetch, () => time)
    service = createService()
    const connect = (company: string, code: string, realm: string) => service!.connect(actor, company, code, realm, state, nonce)
    let activeConsumers = 0
    let maximumConsumers = 0
    const consume = () => service!.consumeOAuthState('fictional-state', async () => {
      activeConsumers++
      maximumConsumers = Math.max(maximumConsumers, activeConsumers)
      await new Promise((resolve) => setTimeout(resolve, 50))
      activeConsumers--
    })
    await Promise.all([consume(), consume()])
    expect(maximumConsumers).toBe(1)
    await connect(a, 'fictional-code-a', '111')
    const logs = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(connect(b, 'fictional-code-b', '111')).rejects.toMatchObject({ code: 'REALM_IN_USE' })
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] Sandbox realm is already connected to another client; no token exchange was attempted.')
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] Database storage step: realm reservation.')
    expect(exchanges).toBe(1)
    await expect(connect(b, 'fictional code-b', '222')).rejects.toThrow('Invalid QuickBooks callback')
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] Sandbox connection failed at stage: OAuth validation.')
    rejectExchange = true
    await expect(connect(b, 'fictional-code-b', '222')).rejects.toThrow('authorization could not be verified')
    rejectExchange = false
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] Token endpoint rejected the request (HTTP 401).')
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] Sandbox connection failed at stage: token exchange.')
    rejectSandboxCompany = true
    await expect(connect(b, 'fictional-code-b', '222')).rejects.toThrow('Authorization was revoked')
    expect(revocations).toBe(1)
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] Sandbox connection failed at stage: company verification.')
    expect(await service.status(actor, b)).toEqual({ connected: false })
    rejectSandboxCompany = false
    await expect(connect(b, 'fictional-code-b', '333')).rejects.toThrow('Authorization was revoked')
    expect(await service.status(actor, b)).toEqual({ connected: false })
    for (const invalid of ['missing-id-token', 'missing-realm', 'wrong-realm', 'conflicting-realms', 'wrong-nonce', 'bad-signature', 'wrong-issuer', 'wrong-audience', 'expired'] as const) {
      invalidIdentity = invalid
      await expect(connect(b, 'fictional-code-b', '222')).rejects.toThrow('Authorization was revoked')
      expect(await service.status(actor, b)).toEqual({ connected: false })
    }
    invalidIdentity = 'none'
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] OpenID token response lacked an ID token.')
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] ID token claim validation (nonce) failed; details suppressed.')
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] ID token signature verification failed; details suppressed.')
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] OpenID progress: signing-key response.')
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] Verified ID token did not contain the expected realm claim.')
    for (const invalid of [{}, { CompanyInfo: [] }, { CompanyInfo: { Id: 1 } }, { CompanyInfo: { Id: ' ' } }]) {
      companyResponse = invalid
      await expect(connect(b, 'fictional-code-b', '222')).rejects.toThrow('Authorization was revoked')
      expect(await service.status(actor, b)).toEqual({ connected: false })
    }
    companyResponse = undefined
    rejectProtection = true
    await expect(connect(b, 'fictional-code-b', '222')).rejects.toThrow('Authorization was revoked')
    rejectProtection = false
    expect(logs).toHaveBeenCalledWith('[local QuickBooks] Sandbox connection failed at stage: encryption.')
    await admin.query(`REVOKE UPDATE (protected_tokens) ON ledgerops_local_quickbooks_connections FROM ${ledger.role}`)
    try {
      await expect(connect(b, 'fictional-code-b', '222')).rejects.toThrow('Authorization was revoked')
      expect(logs).toHaveBeenCalledWith('[local QuickBooks] Sandbox connection failed at stage: database storage.')
      expect(logs).toHaveBeenCalledWith('[local QuickBooks] Database storage step: token update.')
    } finally {
      await admin.query(`GRANT UPDATE (protected_tokens) ON ledgerops_local_quickbooks_connections TO ${ledger.role}`)
    }
    const messages = logs.mock.calls.flat().join(' ')
    expect(messages).not.toContain('fictional-secret')
    expect(messages).not.toContain('fictional-code-b')
    expect(messages).not.toContain('fictional-refresh-b')
    logs.mockRestore()
    await connect(b, 'fictional-code-b', '222')
    expect(await service.count(actor, a, 'Account')).toEqual({ count: 1 })
    await expect(service.count(otherActor, a, 'Account')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    const draftA = { statementDate: '2026-01-31', statement: '123.45', checked: ['Purchase:transaction-1'], version: 0 }
    const draftB = { statementDate: '2026-02-28', statement: '9.00', checked: [], version: 0 }
    expect(await service.saveReviewDraft(actor, a, 'bank-1', draftA)).toEqual({ version: 1 })
    expect(await service.saveReviewDraft(actor, b, 'bank-1', draftB)).toEqual({ version: 1 })
    const periodDraft = { periodStart: '2026-01-01', periodEnd: '2026-01-31', statement: '123.45', checked: ['Purchase:transaction-1'], version: 0 }
    const bankStatement = {
      fileName: 'fictional.csv', csv: 'Date,Description,Amount\n2026-01-15,Office supplies,-20.00',
      periodStart: '2026-01-01', periodEnd: '2026-01-31', currency: 'USD', openingBalance: '100.00', closingBalance: '80.00',
      mapping: { hasHeader: true, date: 0, description: 1, amount: 2, debitMeans: 'decrease', positiveMeans: 'increase', dateFormat: 'auto' },
    }
    const statementInput = { statement: bankStatement, confirmedOverlaps: [] }
    expect(await service.importStatement(actor, a, 'bank-1', statementInput, true)).toMatchObject({ overlaps: [], balancesVerified: true, accountCurrencyVerified: true })
    const imported = await service.importStatement(actor, a, 'bank-1', statementInput, false)
    expect(imported).toHaveProperty('id')
    await expect(service.importStatement(actor, a, 'bank-1', statementInput, false)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(service.importStatement(actor, a, 'bank-1', { ...statementInput, statement: { ...bankStatement, fileName: 'other.csv', csv: `${bankStatement.csv}\n` } }, false)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(service.importStatement(actor, a, 'bank-1', { ...statementInput, statement: { ...bankStatement, closingBalance: '81.00' } }, false)).rejects.toThrow('does not equal')
    await expect(service.importStatement(actor, a, 'bank-1', { ...statementInput, statement: { ...bankStatement, currency: 'EUR' } }, false)).rejects.toThrow('currency does not match')
    await expect(service.importStatement(otherActor, a, 'bank-1', statementInput, false)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(service.importStatement(actor, a, 'foreign-account', statementInput, false)).rejects.toThrow('belonging to this client')
    failQuery = true
    await expect(service.importStatement(actor, a, 'bank-1', statementInput, true)).rejects.toThrow('could not be verified')
    expect((await service.statementImports(actor, b, 'bank-1')).imports).toHaveLength(0)
    const overlapping = { ...statementInput, statement: { ...bankStatement, csv: bankStatement.csv.replace('Office supplies', 'Fictional purchase') } }
    const overlap = await service.importStatement(actor, a, 'bank-1', overlapping, true)
    expect(overlap).toMatchObject({ overlaps: [{ id: expect.any(String) }] })
    await expect(service.importStatement(actor, a, 'bank-1', overlapping, false)).rejects.toMatchObject({ code: 'CONFLICT' })
    const firstId = (await service.statementImports(actor, a, 'bank-1')).imports[0].id
    await service.importStatement(actor, a, 'bank-1', { ...overlapping, confirmedOverlaps: [firstId] }, false)
    const match = { importId: firstId, lineId: 'line-1', version: 0, action: 'confirmed', entity: 'Purchase', transactionId: 'txn-1', reason: '' }
    await expect(service.reviewStatementMatch(otherActor, a, 'bank-1', match)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(service.reviewStatementMatch(actor, a, 'other-account', match)).rejects.toThrow('statement line is unavailable')
    await expect(service.reviewStatementMatch(actor, a, 'bank-1', { ...match, transactionId: 'wrong-account' })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await service.reviewStatementMatch(actor, a, 'bank-1', match)).toEqual({ version: 1 })
    const otherId = (await service.statementImports(actor, a, 'bank-1')).imports.find((row) => row.id !== firstId).id
    await expect(service.reviewStatementMatch(actor, a, 'bank-1', { ...match, importId: otherId })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(service.reviewStatementMatch(actor, a, 'bank-1', { ...match, action: 'removed', version: 1, reason: '' })).rejects.toThrow('Invalid statement match')
    expect(await service.reviewStatementMatch(actor, a, 'bank-1', { ...match, action: 'removed', version: 1, reason: 'Wrong candidate' })).toEqual({ version: 2 })
    expect(await service.reviewStatementMatch(actor, a, 'bank-1', { ...match, importId: otherId })).toEqual({ version: 1 })
    await service.importStatement(actor, b, 'bank-1', statementInput, false)
    const february = { ...statementInput, statement: { ...bankStatement, csv: bankStatement.csv.replace('2026-01-15', '2026-02-15'),
      periodStart: '2026-02-01', periodEnd: '2026-02-28' } }
    const race = await Promise.allSettled([
      service.importStatement(actor, b, 'bank-1', february, false), service.importStatement(actor, b, 'bank-1', february, false),
    ])
    expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(race.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const march = { ...statementInput, statement: { ...bankStatement, csv: bankStatement.csv.replace('2026-01-15', '2026-03-15'),
      periodStart: '2026-03-01', periodEnd: '2026-03-31' } }
    omitAccountCurrency = true
    expect(await service.importStatement(actor, b, 'bank-1', march, true)).toMatchObject({ accountCurrencyVerified: false })
    await expect(service.importStatement(actor, b, 'bank-1', march, false)).rejects.toMatchObject({ code: 'CONFLICT' })
    await service.importStatement(actor, b, 'bank-1', { ...march, confirmedCurrencyUnverified: true }, false)
    omitAccountCurrency = false
    expect((await service.statementImports(actor, a, 'bank-1')).imports).toHaveLength(2)
    expect((await service.statementImports(actor, a, 'bank-1')).matches).toHaveLength(3)
    expect((await service.statementImports(actor, b, 'bank-1')).imports).toHaveLength(3)
    expect(await service.saveReconciliationPeriod(actor, a, 'bank-1', periodDraft)).toEqual({ version: 1 })
    expect(await service.saveReconciliationPeriod(actor, b, 'bank-1', { ...periodDraft, statement: '9.00' })).toEqual({ version: 1 })
    expect(await service.saveReconciliationPeriod(actor, a, 'bank-1', { ...periodDraft, periodStart: '2026-02-01', periodEnd: '2026-02-28' })).toEqual({ version: 1 })
    await expect(service.saveReconciliationPeriod(actor, a, 'bank-1', periodDraft)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(service.reconciliationHistory(otherActor, a, 'bank-1')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect((await service.reconciliationHistory(actor, a, 'bank-1')).events).toHaveLength(2)
    expect((await service.reconciliationHistory(actor, b, 'bank-1')).events).toHaveLength(1)
    reviewFixtures = true
    missingVersion = true
    await expect(service.statementReview(actor, a, '2026-01')).rejects.toThrow('versions are incomplete')
    missingVersion = false
    inconsistentCount = true
    await expect(service.statementReview(actor, a, '2026-01')).rejects.toThrow('counts changed')
    inconsistentCount = false
    const initialReview = await service.statementReview(actor, a, '2026-01')
    expect(initialReview.state).toBe('open')
    await expect(service.statementReview(otherActor, a, '2026-01')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    sourceVersion = '1'
    await expect(service.signStatementReview(actor, a, '2026-01', { fingerprint: initialReview.evidence.fingerprint, version: 0, note: '' })).rejects.toMatchObject({ code: 'CONFLICT' })
    sourceVersion = '0'
    expect(await service.signStatementReview(actor, a, '2026-01', { fingerprint: initialReview.evidence.fingerprint, version: 0, note: 'Reviewed' })).toEqual({ version: 1 })
    expect((await service.statementReview(actor, a, '2026-01')).state).toBe('current')
    expect((await service.statementReview(actor, b, '2026-01')).state).toBe('open')
    sourceContent = 'Changed with the same version'
    expect((await service.statementReview(actor, a, '2026-01')).state).toBe('stale')
    failReport = true
    await expect(service.statementReview(actor, a, '2026-01')).rejects.toThrow('could not return')
    expect(await service.reopenStatementReview(actor, a, '2026-01', { version: 1, reason: 'Source changed' })).toEqual({ version: 2 })
    const events = await service.statementReviewHistory(actor, a, '2026-01')
    expect(events.history.map((event) => [event.action, event.actorId])).toEqual([['reopened', userId], ['signed', userId]])
    reviewFixtures = false
    sourceVersion = '0'
    sourceContent = 'Original'
    reportQueries.length = 0
    await expect(service.saveReviewDraft(actor, a, 'bank-1', draftA)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(service.saveReviewDraft(otherActor, a, 'bank-1', draftA)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(service.reviewDraft(otherActor, a, 'bank-1')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(service.saveReviewDraft(actor, a, 'bank-1', { ...draftA, checked: ['Invalid:1'] })).rejects.toThrow('Invalid reconciliation')
    expect((await service.query(actor, a, 'Account', 1)).items[0].id).toBe('a-record')
    expect((await service.query(actor, a, 'Account', 1)).items[0]).toMatchObject({ currentBalance: 125, currency: 'USD', active: true })
    expect((await service.query(actor, a, 'Purchase', 1)).items[0]).toMatchObject({
      counterparty: 'Fictional Vendor', accountIds: ['bank-1'], categoryStatus: 'missing',
      lines: [{ description: 'Supplies', amount: 20, category: 'Uncategorized Expense', categoryStatus: 'missing' }],
    })
    omitExpenseAccount = true
    expect((await service.query(actor, a, 'Purchase', 1)).items[0].categoryStatus).toBe('unavailable')
    omitExpenseAccount = false
    expect((await service.query(actor, b, 'Invoice', 1)).items[0]).toMatchObject({
      id: 'b-record', counterparty: 'Fictional Customer', dueDate: '2026-02-01', amount: 120, balance: 40,
    })
    expect((await service.report(actor, a, 'profit-loss', '2026-01-01', '2026-01-31')).Header.ReportName).toBe('A report')
    expect((await service.report(actor, b, 'profit-loss', '2026-01-01', '2026-01-31')).Header.ReportName).toBe('B report')
    await service.report(actor, a, 'ar-aging', '2026-01-01', '2026-01-31')
    expect(new URLSearchParams(reportQueries[0]).get('start_date')).toBe('2026-01-01')
    expect(new URLSearchParams(reportQueries[0]).get('accounting_method')).toBe('Accrual')
    expect(new URLSearchParams(reportQueries[2]).get('report_date')).toBe('2026-01-31')
    await expect(service.report(otherActor, a, 'profit-loss', '2026-01-01', '2026-01-31')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(service.report(actor, a, 'profit-loss', '2026-02-30', '2026-03-01')).rejects.toThrow('Invalid Sandbox report or dates')
    expect(used).toEqual(expect.arrayContaining([
      '/v3/company/111/query:Bearer fictional-access-a', '/v3/company/222/query:Bearer fictional-access-b',
    ]))
    malformedQuery = true
    await expect(service.query(actor, a, 'Account', 1)).rejects.toThrow('without an identifier')
    malformedQuery = false
    const raw = await admin.query<{ protected_tokens: Buffer }>('SELECT protected_tokens FROM ledgerops_local_quickbooks_connections')
    expect(raw.rows).toHaveLength(2)
    expect(raw.rows.some((row) => row.protected_tokens.includes(Buffer.from('fictional-refresh')))).toBe(false)
    const savedB = (await admin.query<{ protected_tokens: Buffer }>(
      'SELECT protected_tokens FROM ledgerops_local_quickbooks_connections WHERE firm_id=$1 AND company_id=$2', [firmId, b],
    )).rows[0].protected_tokens
    const legacy = JSON.parse((await protection.unprotect(savedB)).toString('utf8')) as Record<string, unknown>
    delete legacy.realmVerified
    await admin.query('UPDATE ledgerops_local_quickbooks_connections SET protected_tokens=$3 WHERE firm_id=$1 AND company_id=$2',
      [firmId, b, await protection.protect(Buffer.from(JSON.stringify(legacy)))])
    expect(await service.status(actor, b)).toEqual({ connected: true, requiresReauthorization: true })
    await expect(service.query(actor, b, 'Account', 1)).rejects.toThrow('predates verified company binding')
    await expect(service.report(actor, b, 'profit-loss', '2026-01-01', '2026-01-31')).rejects.toThrow('predates verified company binding')
    await admin.query('UPDATE ledgerops_local_quickbooks_connections SET protected_tokens=$3 WHERE firm_id=$1 AND company_id=$2', [firmId, b, savedB])
    await admin.query(`UPDATE ledgerops_local_quickbooks_connections SET protected_tokens=(
      SELECT protected_tokens FROM ledgerops_local_quickbooks_connections WHERE firm_id=$1 AND company_id=$2)
      WHERE firm_id=$1 AND company_id=$3`, [firmId, a, b])
    await expect(service.status(actor, b)).rejects.toMatchObject({ code: 'RECONNECT' })
    await admin.query('UPDATE ledgerops_local_quickbooks_connections SET protected_tokens=$3 WHERE firm_id=$1 AND company_id=$2', [firmId, b, savedB])

    const restricted = new pg.Pool({ connectionString: ledger.url, max: 1 })
    try {
      const connection = await restricted.connect()
      try {
        await connection.query('BEGIN')
        expect((await connection.query('SELECT company_id FROM ledgerops_local_quickbooks_connections')).rowCount).toBe(0)
        expect((await connection.query('SELECT company_id FROM ledgerops_local_quickbooks_review_drafts')).rowCount).toBe(0)
        expect((await connection.query('SELECT company_id FROM ledgerops_local_qb_reconciliation_history')).rowCount).toBe(0)
        expect((await connection.query('SELECT company_id FROM ledgerops_local_statement_imports')).rowCount).toBe(0)
        expect((await connection.query('SELECT company_id FROM ledgerops_local_statement_matches')).rowCount).toBe(0)
        await connection.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, createCompanyLedgerContextToken(actor, a, secret)])
        expect((await connection.query('SELECT company_id FROM ledgerops_local_quickbooks_connections')).rows).toEqual([{ company_id: a }])
        expect((await connection.query('SELECT company_id FROM ledgerops_local_quickbooks_review_drafts')).rows).toEqual([{ company_id: a }])
        expect((await connection.query('SELECT DISTINCT company_id FROM ledgerops_local_qb_reconciliation_history')).rows).toEqual([{ company_id: a }])
        expect((await connection.query('SELECT DISTINCT company_id FROM ledgerops_local_qb_review_history')).rows).toEqual([{ company_id: a }])
        expect((await connection.query('SELECT DISTINCT company_id FROM ledgerops_local_statement_imports')).rows).toEqual([{ company_id: a }])
        expect((await connection.query('SELECT DISTINCT company_id FROM ledgerops_local_statement_matches')).rows).toEqual([{ company_id: a }])
        await connection.query('SAVEPOINT import_immutable')
        await expect(connection.query('UPDATE ledgerops_local_statement_imports SET file_name=$1', ['changed.csv'])).rejects.toMatchObject({ code: '42501' })
        await connection.query('ROLLBACK TO SAVEPOINT import_immutable')
        await connection.query('SAVEPOINT import_actor')
        await expect(connection.query(`INSERT INTO ledgerops_local_statement_imports
          (id,firm_id,company_id,realm_fingerprint,account_id,period_start,period_end,raw_fingerprint,normalized_fingerprint,
           file_name,currency,currency_verified,opening_cents,closing_cents,mapping,lines,confirmed_overlaps,actor_id)
          SELECT $2,firm_id,company_id,realm_fingerprint,account_id,period_start,period_end,raw_fingerprint,normalized_fingerprint,
           file_name,currency,currency_verified,opening_cents,closing_cents,mapping,lines,confirmed_overlaps,$3
          FROM ledgerops_local_statement_imports WHERE company_id=$1 LIMIT 1`, [a, randomUUID(), otherUserId])).rejects.toMatchObject({ code: '42501' })
        await connection.query('ROLLBACK TO SAVEPOINT import_actor')
        await connection.query('SAVEPOINT match_actor')
        await expect(connection.query(`INSERT INTO ledgerops_local_statement_matches
          (firm_id,company_id,realm_fingerprint,account_id,import_id,line_id,version,action,entity,transaction_id,reason,actor_id)
          SELECT firm_id,company_id,realm_fingerprint,account_id,import_id,line_id,900,'removed',entity,transaction_id,'fictional',$2
          FROM ledgerops_local_statement_matches WHERE company_id=$1 LIMIT 1`, [a, otherUserId])).rejects.toMatchObject({ code: '42501' })
        await connection.query('ROLLBACK TO SAVEPOINT match_actor')
        await connection.query('SAVEPOINT actor_test')
        await expect(connection.query(`INSERT INTO ledgerops_local_qb_reconciliation_history
          (firm_id,company_id,realm_fingerprint,account_id,period_start,period_end,version,statement_balance,checked,actor_id)
          SELECT firm_id,company_id,realm_fingerprint,'bank-1','2025-01-01','2025-01-31',1,'','[]'::jsonb,$2
          FROM ledgerops_local_quickbooks_connections WHERE company_id=$1`, [a, otherUserId])).rejects.toMatchObject({ code: '42501' })
        await connection.query('ROLLBACK TO SAVEPOINT actor_test')
        expect((await connection.query("UPDATE ledgerops_local_quickbooks_review_drafts SET statement_balance='8' WHERE company_id=$1", [b])).rowCount).toBe(0)
        expect((await connection.query('DELETE FROM ledgerops_local_quickbooks_connections WHERE company_id=$1', [b])).rowCount).toBe(0)
        await connection.query('ROLLBACK')
      } finally { connection.release() }
    } finally { await restricted.end() }
    await expect(service.status(otherActor, a)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await admin.query("UPDATE client_memberships SET status='revoked' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [firmId, a, userId])
    await expect(service.query(actor, a, 'Account', 1)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await admin.query("UPDATE client_memberships SET status='active' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [firmId, a, userId])

    await service.close()
    service = createService()
    expect(await service.reviewDraft(actor, a, 'bank-1')).toEqual({ ...draftA, version: 1 })
    expect(await service.reviewDraft(actor, b, 'bank-1')).toEqual({ ...draftB, version: 1 })
    expect(await service.status(actor, a)).toEqual({ connected: true })
    expect(await service.status(actor, b)).toEqual({ connected: true })
    expect((await service.statementImports(actor, a, 'bank-1')).imports).toHaveLength(2)
    expect((await service.statementImports(actor, b, 'bank-1')).imports).toHaveLength(3)
    const worker = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', path.join(process.cwd(), 'test-support', 'localQuickBooksRestartWorker.ts'),
    ], { env: {
      ...process.env, TEST_LEDGER_URL: ledger.url, TEST_MANAGER_URL: manager.url, TEST_SECRET: secret.toString('hex'),
      TEST_FIRM: firmId, TEST_USER: userId, TEST_COMPANY: a,
    }, timeout: 20000 })
    expect(JSON.parse(worker.stdout)).toEqual({ status: { connected: true }, record: 'persisted-in-new-process', draft: { ...draftA, version: 1 },
      periods: 2, reviewActions: ['reopened', 'signed'], imports: 2, matchEvents: 3 })
    const capacity = await admin.connect()
    try {
      await capacity.query('BEGIN')
      await capacity.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, createCompanyLedgerContextToken(actor, b, secret)])
      await capacity.query(`INSERT INTO ledgerops_local_statement_imports
        (id,firm_id,company_id,realm_fingerprint,account_id,period_start,period_end,raw_fingerprint,normalized_fingerprint,
         file_name,currency,currency_verified,mapping,lines,confirmed_overlaps,actor_id)
        SELECT gen_random_uuid(),$1,$2,realm_fingerprint,'bank-1','2024-01-01','2024-01-31',
          decode(lpad(to_hex(n),64,'0'),'hex'),decode(lpad(to_hex(n+10000),64,'0'),'hex'),
          'fictional.csv','USD',true,'{}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3
        FROM ledgerops_local_quickbooks_connections CROSS JOIN generate_series(1,997) AS n WHERE firm_id=$1 AND company_id=$2`,
      [firmId, b, userId])
      await capacity.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, createCompanyLedgerContextToken(actor, a, secret)])
      await capacity.query(`INSERT INTO ledgerops_local_statement_matches
        (firm_id,company_id,realm_fingerprint,account_id,import_id,line_id,version,action,entity,transaction_id,reason,actor_id)
        SELECT firm_id,company_id,realm_fingerprint,account_id,import_id,line_id,n+2,'removed',entity,transaction_id,'fictional',$2
        FROM ledgerops_local_statement_matches CROSS JOIN generate_series(1,9997) AS n
        WHERE import_id=$1 AND version=1`, [firstId, userId])
      await capacity.query('COMMIT')
    } finally { capacity.release() }
    expect((await service.statementImports(actor, b, 'bank-1')).imports).toHaveLength(1000)
    await expect(service.importStatement(actor, b, 'bank-1', statementInput, false)).rejects.toThrow('1,000-import limit')
    expect((await service.statementImports(actor, a, 'bank-1')).matches).toHaveLength(10000)
    await expect(service.reviewStatementMatch(actor, a, 'bank-1', { ...match, importId: otherId, action: 'removed', version: 1, reason: 'Correction' })).rejects.toThrow('10,000-event limit')
    time += 3600000
    await Promise.all([service.query(actor, a, 'Account', 1), service.query(actor, a, 'Account', 1)])
    expect(refreshes).toBe(1)
    time += 3600000
    failQuery = true
    await expect(service.query(actor, a, 'Account', 1)).rejects.toThrow('could not return')
    await service.query(actor, a, 'Account', 1)
    expect(refreshes).toBe(2)
    time += 3600000
    failReport = true
    await expect(service.report(actor, a, 'profit-loss', '2026-01-01', '2026-01-31')).rejects.toThrow('could not return')
    await service.report(actor, a, 'profit-loss', '2026-01-01', '2026-01-31')
    expect(refreshes).toBe(3)
    revokeFails = true
    await expect(service.disconnect(actor, a)).rejects.toThrow('revocation')
    expect(await service.status(actor, a)).toEqual({ connected: true })
    revokeFails = false
    await admin.query('UPDATE firm_clients SET archived=true WHERE firm_id=$1 AND id=$2', [firmId, a])
    await expect(service.query(actor, a, 'Account', 1)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await service.disconnect(actor, a)
    expect((await admin.query('SELECT company_id FROM ledgerops_local_quickbooks_review_drafts')).rows).toEqual([{ company_id: b }])
    expect((await admin.query('SELECT count(*)::int AS n FROM ledgerops_local_qb_reconciliation_history WHERE company_id=$1', [a])).rows[0].n).toBe(2)
    expect((await admin.query('SELECT count(*)::int AS n FROM ledgerops_local_qb_review_history WHERE company_id=$1', [a])).rows[0].n).toBe(2)
    expect(await service.status(actor, a)).toEqual({ connected: false })
    expect(await service.status(actor, b)).toEqual({ connected: true })
    failRefresh = true
    await expect(service.query(actor, b, 'Account', 1)).rejects.toThrow('refresh was not confirmed')
    expect(await service.status(actor, b)).toEqual({ connected: true })
    await service.forget(actor, b)
    expect(await service.status(actor, b)).toEqual({ connected: false })
  }, 180000)
})
