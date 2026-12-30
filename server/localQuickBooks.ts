import pg from 'pg'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import * as oidc from 'openid-client'
import { COMPANY_LEDGER_CONTEXT_SETTING, createCompanyLedgerContextToken, type CompanyLedgerContextIdentity } from './companyLedgerContext.js'
import type { LocalClientManagementStore } from './localClientManagement.js'
import type { LocalQuickBooksTokenProtection } from './localQuickBooksTokenProtection.js'
import { parseMoneyToCents } from '../shared/reconciliation.js'
import { parsePeriodKey, periodEnd } from '../shared/period.js'
import { parseQbReport, type QbReportJson } from '../shared/qbReports.js'
import { figureFrom, statementFacts } from '../shared/monthEndFacts.js'
import { validateStatementImport } from '../shared/statementImport.js'

const authEndpoint = 'https://appcenter.intuit.com/connect/oauth2'
const tokenEndpoint = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer'
const revokeEndpoint = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke'
const sandboxOrigin = 'https://sandbox-quickbooks.api.intuit.com'
const redirectUri = 'http://localhost:5173/api/local-quickbooks/callback'
const issuer = 'https://oauth.platform.intuit.com/op/v1'
const jwksEndpoint = 'https://oauth.platform.intuit.com/op/v1/jwks'
const statementMatchEntities = ['Purchase', 'Deposit', 'Payment', 'Transfer', 'CreditCardPayment', 'BillPayment', 'SalesReceipt', 'RefundReceipt', 'JournalEntry'] as const
export const localQuickBooksEntities = ['Account', 'Purchase', 'Deposit', 'Payment', 'Transfer', 'CreditCardPayment', 'BillPayment', 'SalesReceipt', 'RefundReceipt', 'JournalEntry', 'Invoice', 'Bill', 'CreditMemo', 'VendorCredit'] as const
export type LocalQuickBooksEntity = typeof localQuickBooksEntities[number]
export const localQuickBooksReports = {
  'profit-loss': 'ProfitAndLoss',
  'balance-sheet': 'BalanceSheet',
  'cash-flow': 'CashFlow',
  'trial-balance': 'TrialBalance',
  'general-ledger': 'GeneralLedger',
  'ar-aging': 'AgedReceivables',
  'ap-aging': 'AgedPayables',
} as const
export type LocalQuickBooksReport = keyof typeof localQuickBooksReports

type Tokens = {
  firmId: string
  companyId: string
  realmId: string
  accessToken: string
  refreshToken: string
  expiresAt: number
  realmVerified?: true
}
type Config = { clientId: string; clientSecret: string }
type ConnectionStage = 'OAuth validation' | 'client authorization' | 'token exchange' | 'company verification' | 'encryption' | 'database storage'
type StatementEvidence = {
  fingerprint: string; period: string; sourceCounts: Record<string, number>; netIncomeCents: number; totalAssetsCents: number
  checks: { report: string; label: string; detail: string }[]
}

export class LocalQuickBooksError extends Error {
  constructor(readonly code: 'FORBIDDEN' | 'NOT_CONNECTED' | 'ALREADY_CONNECTED' | 'REALM_IN_USE' | 'RECONNECT' | 'UNAVAILABLE' | 'CONFLICT', message: string) {
    super(message)
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function reference(value: unknown, key: 'name' | 'value'): string {
  return isObject(value) && typeof value[key] === 'string' ? value[key].trim() : ''
}

function recordDetails(item: Record<string, unknown>) {
  const rawLines = Array.isArray(item.Line) ? item.Line : []
  const lines = rawLines.filter(isObject).map((line) => {
    const expense = line.DetailType === 'AccountBasedExpenseLineDetail' && isObject(line.AccountBasedExpenseLineDetail)
      ? line.AccountBasedExpenseLineDetail : null
    const category = expense ? reference(expense.AccountRef, 'name') : ''
    const categoryStatus = !expense ? 'unavailable' : /^uncategorized/i.test(category)
      ? 'missing' : category ? 'categorized' : 'unavailable'
    return {
      description: typeof line.Description === 'string' ? line.Description : '',
      amount: typeof line.Amount === 'number' && Number.isFinite(line.Amount) ? line.Amount : null,
      category,
      categoryStatus,
    }
  })
  const accountRefs = [item.AccountRef, item.DepositToAccountRef, item.FromAccountRef, item.ToAccountRef,
    item.BankAccountRef, item.CreditCardAccountRef,
    isObject(item.CheckPayment) ? item.CheckPayment.BankAccountRef : null,
    isObject(item.CreditCardPayment) ? item.CreditCardPayment.CCAccountRef : null]
  return {
    description: typeof item.PrivateNote === 'string' ? item.PrivateNote : typeof item.Memo === 'string' ? item.Memo : '',
    currency: reference(item.CurrencyRef, 'value'),
    currentBalance: typeof item.CurrentBalance === 'number' && Number.isFinite(item.CurrentBalance) ? item.CurrentBalance : null,
    active: typeof item.Active === 'boolean' ? item.Active : null,
    accountIds: [...new Set(accountRefs.map((ref) => reference(ref, 'value')).filter(Boolean))],
    lines,
    categoryStatus: lines.some((line) => line.categoryStatus === 'missing') ? 'missing'
      : lines.length > 0 && lines.length === rawLines.length && lines.every((line) => line.categoryStatus === 'categorized')
        ? 'categorized' : 'unavailable',
  }
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function validReviewChecks(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 5000
    && value.every((item: unknown) => typeof item === 'string' && /^(Purchase|Deposit|Payment|Transfer|CreditCardPayment|BillPayment|SalesReceipt|RefundReceipt|JournalEntry):[a-zA-Z0-9._:-]{1,128}$/.test(item))
    && new Set(value).size === value.length
}

function oidcFailureCategory(error: unknown): string {
  const categories: Record<string, string> = {
    OAUTH_JWT_CLAIM_COMPARISON_FAILED: 'ID token claim validation',
    OAUTH_JWT_TIMESTAMP_CHECK_FAILED: 'ID token timestamp validation',
    OAUTH_INVALID_RESPONSE: 'invalid OpenID response',
    OAUTH_RESPONSE_IS_NOT_CONFORM: 'unexpected OpenID HTTP response',
    OAUTH_RESPONSE_IS_NOT_JSON: 'invalid OpenID response format',
    OAUTH_UNSUPPORTED_OPERATION: 'unsupported OpenID operation',
    OAUTH_TIMEOUT: 'OpenID request timeout',
  }
  if (!isObject(error)) return 'OpenID verification'
  const code = error.code
  const category = typeof code === 'string' && Object.hasOwn(categories, code) ? categories[code] : 'OpenID verification'
  let cause: unknown = error
  for (let depth = 0; depth < 4 && isObject(cause); depth++) {
    const claim = cause.claim
    if (code === 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'
      && (claim === 'nonce' || claim === 'iss' || claim === 'aud' || claim === 'azp')) {
      return `${category} (${claim})`
    }
    if (code === 'OAUTH_INVALID_RESPONSE') {
      const message = cause.message
      if (message === 'JWT signature verification failed') return 'ID token signature verification'
      if (message === 'JWT "aud" (audience) claim missing') return 'ID token missing audience'
      if (message === 'JWT "exp" (expiration time) claim missing') return 'ID token missing expiration'
      if (message === 'JWT "iat" (issued at) claim missing') return 'ID token missing issued-at'
      if (message === 'JWT "iss" (issuer) claim missing') return 'ID token missing issuer'
      if (message === 'JWT "sub" (subject) claim missing') return 'ID token missing subject'
      if (message === 'JWT "nonce" (nonce) claim missing') return 'ID token missing nonce'
      if (message === 'unexpected JWT "typ" header parameter value') return 'ID token type validation'
      if (message === 'unexpected JWT "alg" header parameter') return 'ID token algorithm validation'
      if (typeof message === 'string') {
        const invalidTokenResponseFields = [
          '"response" body "access_token" property must be a string',
          '"response" body "access_token" property must not be empty',
          '"response" body "token_type" property must be a string',
          '"response" body "token_type" property must not be empty',
          '"response" body "expires_in" property must be a number',
          '"response" body "expires_in" property must be a non-negative number',
          '"response" body "refresh_token" property must be a string',
          '"response" body "refresh_token" property must not be empty',
          '"response" body "scope" property must be a string',
          '"response" body "id_token" property must be a string',
          '"response" body "id_token" property must not be empty',
          '"response" body must be a top level object',
        ]
        if (invalidTokenResponseFields.includes(message)) return 'OpenID token response structure'
        const invalidJwtFields = [
          'Invalid JWT',
          'JWT Header must be a top level object',
          'JWT Payload must be a top level object',
          'unexpected JWT "exp" (expiration time) claim type',
          'unexpected JWT "iat" (issued at) claim type',
          'unexpected JWT "iss" (issuer) claim type',
          'unexpected JWT "nbf" (not before) claim type',
          'unexpected JWT "aud" (audience) claim type',
          'unexpected JWT "sub" (subject) claim type',
        ]
        if (invalidJwtFields.includes(message)) return 'ID token structure'
        if (message === '"response" body "keys" property must be an array'
          || message === '"response" body "keys" property members must be JWK formatted objects') {
          return 'OpenID signing-key response structure'
        }
      }
    }
    cause = cause.cause
  }
  return category
}

function safeToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 && /^[\x21-\x7e]+$/.test(value)
}

function isTokens(value: unknown): value is Tokens {
  return isObject(value) && typeof value.firmId === 'string' && typeof value.companyId === 'string'
    && typeof value.realmId === 'string' && /^\d{1,20}$/.test(value.realmId)
    && safeToken(value.accessToken) && safeToken(value.refreshToken)
    && typeof value.expiresAt === 'number' && Number.isSafeInteger(value.expiresAt)
    && (value.realmVerified === undefined || value.realmVerified === true)
}

export function localQuickBooksConfig(env: NodeJS.ProcessEnv): Config {
  if (env.QUICKBOOKS_ENVIRONMENT !== 'sandbox' || env.QUICKBOOKS_REDIRECT_URI !== redirectUri
    || !safeToken(env.QUICKBOOKS_CLIENT_ID) || !safeToken(env.QUICKBOOKS_CLIENT_SECRET)
    || env.QUICKBOOKS_CLIENT_ID.includes(':')) {
    throw new Error('Local QuickBooks requires Sandbox credentials and the exact localhost callback URI.')
  }
  return { clientId: env.QUICKBOOKS_CLIENT_ID, clientSecret: env.QUICKBOOKS_CLIENT_SECRET }
}

export function localQuickBooksKeyVerifier(secret: Buffer) {
  return createHmac('sha256', secret).update('ledgerops.local.quickbooks.realm-key.v1').digest()
}

export async function assertLocalQuickBooksStore(pool: pg.Pool, secret: Buffer) {
  const privileges = await pool.query<{ allowed: boolean }>(`SELECT
    c.relrowsecurity AND c.relforcerowsecurity AND NOT pg_has_role(current_user, c.relowner, 'MEMBER')
    AND has_table_privilege(current_user, c.oid, 'SELECT')
    AND has_table_privilege(current_user, c.oid, 'INSERT')
    AND has_column_privilege(current_user, c.oid, 'protected_tokens', 'UPDATE')
    AND NOT has_column_privilege(current_user, c.oid, 'firm_id', 'UPDATE')
    AND NOT has_column_privilege(current_user, c.oid, 'company_id', 'UPDATE')
    AND NOT has_column_privilege(current_user, c.oid, 'realm_fingerprint', 'UPDATE')
    AND has_table_privilege(current_user, c.oid, 'DELETE')
    AND NOT has_table_privilege(current_user, c.oid, 'TRUNCATE')
    AND NOT has_table_privilege(current_user, c.oid, 'TRIGGER')
    AND NOT has_table_privilege(current_user, c.oid, 'REFERENCES')
    AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a WHERE a.grantee=0)
    AND EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='realm_fingerprint'
      WHERE i.indrelid=c.oid AND i.indisunique AND i.indisvalid AND i.indisready AND i.indimmediate
      AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts=1 AND i.indnatts=1 AND i.indkey[0]=a.attnum)
    AND (SELECT count(*) = 1 FROM pg_policy p WHERE p.polrelid=c.oid)
    AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid
      AND p.polname='local_quickbooks_company_scope'
      AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY[0::oid]
      AND pg_get_expr(p.polqual,p.polrelid)='ledgerops_company_scope_allowed(firm_id, company_id, false)'
      AND pg_get_expr(p.polwithcheck,p.polrelid)='ledgerops_company_scope_allowed(firm_id, company_id, true)') AS allowed
    FROM pg_class c WHERE c.oid=to_regclass('ledgerops_local_quickbooks_connections')`)
  if (!privileges.rows[0]?.allowed) throw new Error('Local QuickBooks storage does not satisfy its isolation requirements.')
  const drafts = await pool.query<{ allowed: boolean }>(`SELECT
    c.relrowsecurity AND c.relforcerowsecurity AND NOT pg_has_role(current_user, c.relowner, 'MEMBER')
    AND has_table_privilege(current_user,c.oid,'SELECT') AND has_table_privilege(current_user,c.oid,'INSERT')
    AND has_column_privilege(current_user,c.oid,'statement_date','UPDATE')
    AND has_column_privilege(current_user,c.oid,'statement_balance','UPDATE')
    AND has_column_privilege(current_user,c.oid,'checked','UPDATE')
    AND has_column_privilege(current_user,c.oid,'version','UPDATE')
    AND NOT has_column_privilege(current_user,c.oid,'firm_id','UPDATE')
    AND NOT has_column_privilege(current_user,c.oid,'company_id','UPDATE')
    AND NOT has_column_privilege(current_user,c.oid,'account_id','UPDATE')
    AND NOT has_table_privilege(current_user,c.oid,'DELETE')
    AND NOT has_table_privilege(current_user,c.oid,'TRUNCATE')
    AND NOT has_table_privilege(current_user,c.oid,'TRIGGER')
    AND NOT has_table_privilege(current_user,c.oid,'REFERENCES')
    AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0)
    AND (SELECT count(*)=1 FROM pg_policy p WHERE p.polrelid=c.oid)
    AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid
      AND p.polname='local_quickbooks_review_company_scope'
      AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY[0::oid]
      AND pg_get_expr(p.polqual,p.polrelid)='ledgerops_company_scope_allowed(firm_id, company_id, false)'
      AND pg_get_expr(p.polwithcheck,p.polrelid)='ledgerops_company_scope_allowed(firm_id, company_id, true)')
    AND EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='f'
      AND k.confrelid=to_regclass('ledgerops_local_quickbooks_connections') AND k.confdeltype='c'
      AND pg_get_constraintdef(k.oid) LIKE 'FOREIGN KEY (firm_id, company_id) REFERENCES %')
    AS allowed FROM pg_class c WHERE c.oid=to_regclass('ledgerops_local_quickbooks_review_drafts')`)
  if (!drafts.rows[0]?.allowed) throw new Error('Local QuickBooks review storage does not satisfy its isolation requirements.')
  const history = await pool.query<{ allowed: boolean }>(`SELECT count(*)=4 AND bool_and(
    c.relrowsecurity AND c.relforcerowsecurity AND NOT pg_has_role(current_user,c.relowner,'MEMBER')
    AND has_table_privilege(current_user,c.oid,'SELECT') AND has_table_privilege(current_user,c.oid,'INSERT')
    AND NOT has_table_privilege(current_user,c.oid,'UPDATE')
    AND NOT has_table_privilege(current_user,c.oid,'DELETE')
    AND NOT has_table_privilege(current_user,c.oid,'TRUNCATE')
    AND NOT has_table_privilege(current_user,c.oid,'TRIGGER')
    AND NOT has_table_privilege(current_user,c.oid,'REFERENCES')
    AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      AND has_column_privilege(current_user,c.oid,a.attname,'UPDATE'))
    AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0)
    AND EXISTS (SELECT 1 FROM pg_proc f WHERE f.oid=to_regprocedure('ledgerops_local_qb_history_actor_guard()')
      AND NOT pg_has_role(current_user,f.proowner,'MEMBER'))
    AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal AND t.tgtype=7
      AND t.tgenabled IN ('O','A') AND t.tgfoid=to_regprocedure('ledgerops_local_qb_history_actor_guard()'))
    AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal AND t.tgtype=27
      AND t.tgenabled IN ('O','A') AND t.tgfoid=to_regprocedure('ledgerops_company_ledger_audit_immutable()'))
    AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal AND t.tgtype=34
      AND t.tgenabled IN ('O','A') AND t.tgfoid=to_regprocedure('ledgerops_company_ledger_audit_immutable()'))
    AND (SELECT count(*)=1 FROM pg_policy p WHERE p.polrelid=c.oid)
    AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname=required.policy_name
      AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY[0::oid]
      AND pg_get_expr(p.polqual,p.polrelid)='ledgerops_company_scope_allowed(firm_id, company_id, false)'
      AND pg_get_expr(p.polwithcheck,p.polrelid)='ledgerops_company_scope_allowed(firm_id, company_id, true)')
  ) AS allowed FROM (VALUES
    ('ledgerops_local_qb_reconciliation_history','local_qb_reconciliation_history_scope'),
    ('ledgerops_local_qb_review_history','local_qb_review_history_scope'),
    ('ledgerops_local_statement_imports','local_statement_imports_scope'),
    ('ledgerops_local_statement_matches','local_statement_matches_scope')
  ) AS required(table_name,policy_name)
  JOIN pg_class c ON c.oid=to_regclass(required.table_name)`)
  if (!history.rows[0]?.allowed) throw new Error('Local QuickBooks history storage does not satisfy its isolation requirements.')
  const config = await pool.query<{ verifier: Buffer; safe: boolean }>(`SELECT q.realm_key_verifier AS verifier,
    NOT pg_has_role(current_user, c.relowner, 'MEMBER')
    AND has_table_privilege(current_user, c.oid, 'SELECT')
    AND NOT has_table_privilege(current_user, c.oid, 'INSERT')
    AND NOT has_table_privilege(current_user, c.oid, 'UPDATE')
    AND NOT has_column_privilege(current_user, c.oid, 'singleton', 'INSERT')
    AND NOT has_column_privilege(current_user, c.oid, 'singleton', 'UPDATE')
    AND NOT has_column_privilege(current_user, c.oid, 'realm_key_verifier', 'INSERT')
    AND NOT has_column_privilege(current_user, c.oid, 'realm_key_verifier', 'UPDATE')
    AND NOT has_table_privilege(current_user, c.oid, 'DELETE')
    AND NOT has_table_privilege(current_user, c.oid, 'TRUNCATE')
    AND NOT has_table_privilege(current_user, c.oid, 'TRIGGER')
    AND NOT has_table_privilege(current_user, c.oid, 'REFERENCES')
    AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a WHERE a.grantee=0) AS safe
    FROM ledgerops_local_quickbooks_configuration q
    JOIN pg_class c ON c.oid=to_regclass('ledgerops_local_quickbooks_configuration')
    WHERE q.singleton=true`)
  const verifier = config.rows[0]?.verifier
  const expected = localQuickBooksKeyVerifier(secret)
  if (config.rows.length !== 1 || !config.rows[0].safe || !Buffer.isBuffer(verifier)
    || verifier.length !== expected.length || !timingSafeEqual(verifier, expected)) {
    throw new Error('Local QuickBooks key binding or configuration privileges do not match.')
  }
}

export class LocalQuickBooksService {
  private readonly pool: pg.Pool

  constructor(
    databaseUrl: string,
    private readonly secret: Buffer,
    private readonly clients: LocalClientManagementStore,
    private readonly protection: LocalQuickBooksTokenProtection,
    private readonly config: Config,
    private readonly send: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 3 })
    this.pool.on('error', () => console.error('[local QuickBooks] idle database error; details suppressed.'))
  }

  async close() { await this.pool.end() }

  async consumeOAuthState<T>(state: string, consume: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 20261202))', [state])
      const result = await consume()
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'OAuth state lock rollback was not confirmed.')
      }
      throw error
    } finally { client.release() }
  }

  authorizationUrl(state: string, nonce: string) {
    const url = new URL(authEndpoint)
    url.search = new URLSearchParams({
      client_id: this.config.clientId, response_type: 'code', scope: 'openid com.intuit.quickbooks.accounting',
      redirect_uri: redirectUri, state, nonce, claims: JSON.stringify({ id_token: { realmId: null, realmid: null } }),
    }).toString()
    return url.toString()
  }

  async authorize(actor: CompanyLedgerContextIdentity, companyId: string, allowArchived = false) {
    const profile = await this.clients.get({ firmId: actor.firmId, userId: actor.userId }, companyId)
    if (profile.archived && !allowArchived) throw new LocalQuickBooksError('FORBIDDEN', 'An active client is required.')
  }

  private async request(url: string, init: RequestInit) {
    try {
      return await this.send(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) })
    } catch {
      throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox could not be reached. Try again.')
    }
  }

  private async tokenRequest(values: URLSearchParams, firmId: string, companyId: string, realmId: string) {
    const basic = Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString('base64')
    const response = await this.request(tokenEndpoint, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: values,
    })
    if (!response.ok) {
      console.error(`[local QuickBooks] Token endpoint rejected the request (HTTP ${response.status}).`)
      throw new LocalQuickBooksError('RECONNECT', 'QuickBooks authorization failed. Reconnect this client.')
    }
    const result: unknown = await response.json()
    if (!isObject(result) || !safeToken(result.access_token) || !safeToken(result.refresh_token)
      || typeof result.expires_in !== 'number' || !Number.isInteger(result.expires_in)
      || result.expires_in < 1 || result.expires_in > 86400) {
      throw new LocalQuickBooksError('RECONNECT', 'QuickBooks returned an invalid token response. Reconnect this client.')
    }
    return {
      firmId, companyId, realmId, accessToken: result.access_token, refreshToken: result.refresh_token,
      expiresAt: this.now() + result.expires_in * 1000,
    }
  }

  private async exchangeCode(
    code: string, state: string, nonce: string, realmId: string, firmId: string, companyId: string,
    captureRefresh: (token: string) => void,
  ): Promise<Tokens> {
    const config = new oidc.Configuration({
      issuer, authorization_endpoint: authEndpoint, token_endpoint: tokenEndpoint, jwks_uri: jwksEndpoint,
      response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'],
    }, this.config.clientId, { client_secret: this.config.clientSecret, id_token_signed_response_alg: 'RS256' },
    oidc.ClientSecretBasic())
    config.timeout = 10
    let progress: 'before token request' | 'token request' | 'token response' | 'signing-key request' | 'signing-key response' = 'before token request'
    config[oidc.customFetch] = async (input, init) => {
      const target = input
      if (target !== tokenEndpoint && target !== jwksEndpoint) throw new Error('Unexpected OpenID endpoint.')
      const body = init.body
      if (body !== undefined && body !== null && typeof body !== 'string' && !(body instanceof URLSearchParams)) {
        throw new Error('Unexpected OpenID request body.')
      }
      progress = target === tokenEndpoint ? 'token request' : 'signing-key request'
      const response = await this.request(target, { method: init.method, headers: init.headers, ...(body ? { body } : {}) })
      progress = target === tokenEndpoint ? 'token response' : 'signing-key response'
      if (target === tokenEndpoint) {
        if (!response.ok) console.error(`[local QuickBooks] Token endpoint rejected the request (HTTP ${response.status}).`)
        else {
          const value: unknown = await response.clone().json()
          if (isObject(value) && safeToken(value.refresh_token)) captureRefresh(value.refresh_token)
          if (!isObject(value) || !safeToken(value.id_token)) console.error('[local QuickBooks] OpenID token response lacked an ID token.')
        }
      }
      return response
    }
    oidc.enableNonRepudiationChecks(config)
    const callback = new URL(redirectUri)
    callback.search = new URLSearchParams({ code, state }).toString()
    let result: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>
    try {
      result = await oidc.authorizationCodeGrant(config, callback, { expectedState: state, expectedNonce: nonce, idTokenExpected: true })
    } catch (error) {
      console.error(`[local QuickBooks] ${oidcFailureCategory(error)} failed; details suppressed.`)
      console.error(`[local QuickBooks] OpenID progress: ${progress}.`)
      throw error
    }
    const claims = result.claims()
    const realm = claims?.realmId ?? claims?.realmid
    if (!claims || (claims.realmId !== undefined && claims.realmid !== undefined && claims.realmId !== claims.realmid)
      || typeof realm !== 'string' || realm !== realmId) {
      console.error('[local QuickBooks] Verified ID token did not contain the expected realm claim.')
      throw new Error('Invalid verified Sandbox realm.')
    }
    if (!safeToken(result.access_token) || !safeToken(result.refresh_token)
      || typeof result.expires_in !== 'number' || !Number.isInteger(result.expires_in)
      || result.expires_in < 1 || result.expires_in > 86400) {
      throw new Error('Invalid verified Sandbox authorization.')
    }
    return { firmId, companyId, realmId, accessToken: result.access_token, refreshToken: result.refresh_token,
      expiresAt: this.now() + result.expires_in * 1000, realmVerified: true }
  }

  private async revoke(token: string) {
    const basic = Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString('base64')
    const response = await this.request(revokeEndpoint, {
      method: 'POST', headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token }),
    })
    if (!response.ok) throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks did not confirm revocation. The connection was retained.')
  }

  private async setContext(client: pg.PoolClient, actor: CompanyLedgerContextIdentity, companyId: string) {
    const token = createCompanyLedgerContextToken(actor, companyId, this.secret)
    await client.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, token])
  }

  private async withCompany<T>(
    actor: CompanyLedgerContextIdentity, companyId: string,
    work: (client: pg.PoolClient) => Promise<T>, allowArchived = false,
  ): Promise<T> {
    await this.authorize(actor, companyId, allowArchived)
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 20261201))', [`${actor.firmId}:${companyId}`])
      await this.setContext(client, actor, companyId)
      const allowed = await client.query<{ allowed: boolean }>(
        'SELECT ledgerops_company_scope_allowed($1,$2,$3) AS allowed', [actor.firmId, companyId, !allowArchived],
      )
      if (allowed.rows[0]?.allowed !== true) throw new LocalQuickBooksError('FORBIDDEN', 'Client access was denied.')
      // The scope check holds the membership and company locks until the transaction ends.
      await this.authorize(actor, companyId, allowArchived)
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'QuickBooks transaction rollback was not confirmed.')
      }
      throw error
    } finally { client.release() }
  }

  private async read(client: pg.PoolClient, actor: CompanyLedgerContextIdentity, companyId: string) {
    await this.setContext(client, actor, companyId)
    const result = await client.query<{ protected_tokens: Buffer }>(
      'SELECT protected_tokens FROM ledgerops_local_quickbooks_connections WHERE firm_id=$1 AND company_id=$2',
      [actor.firmId, companyId],
    )
    if (!result.rows[0]) return null
    try {
      const plain = await this.protection.unprotect(result.rows[0].protected_tokens)
      const tokens: unknown = JSON.parse(plain.toString('utf8'))
      if (!isTokens(tokens) || tokens.firmId !== actor.firmId || tokens.companyId !== companyId) throw new Error('Invalid binding.')
      return tokens
    } catch {
      throw new LocalQuickBooksError('RECONNECT', 'This connection cannot be unlocked by the current Windows user. Revoke it in Intuit, then remove the local connection.')
    }
  }

  private async write(client: pg.PoolClient, tokens: Tokens, actor: CompanyLedgerContextIdentity, onStage?: (stage: ConnectionStage) => void) {
    onStage?.('encryption')
    const protectedTokens = await this.protection.protect(Buffer.from(JSON.stringify(tokens)))
    onStage?.('database storage')
    await this.setContext(client, actor, tokens.companyId)
    const updated = await client.query(`UPDATE ledgerops_local_quickbooks_connections SET protected_tokens=$3
      WHERE firm_id=$1 AND company_id=$2`, [tokens.firmId, tokens.companyId, protectedTokens])
    if (updated.rowCount !== 1) throw new Error('Local Sandbox connection could not be saved.')
  }

  async status(actor: CompanyLedgerContextIdentity, companyId: string) {
    return this.withCompany(actor, companyId, async (client) => {
      const tokens = await this.read(client, actor, companyId)
      return !tokens ? { connected: false } : tokens.realmVerified ? { connected: true } : { connected: true, requiresReauthorization: true }
    }, true)
  }

  async connect(actor: CompanyLedgerContextIdentity, companyId: string, code: string, realmId: string, state: string, nonce: string) {
    if (!safeToken(code) || !/^\d{1,20}$/.test(realmId) || !/^[a-f0-9]{64}$/.test(state) || !/^[a-f0-9]{64}$/.test(nonce)) {
      console.error('[local QuickBooks] Sandbox connection failed at stage: OAuth validation.')
      throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid QuickBooks callback.')
    }
    const diagnostic: { stage: ConnectionStage; storageStep: 'connection lookup' | 'realm reservation' | 'token update' | 'transaction commit' } = {
      stage: 'client authorization', storageStep: 'connection lookup',
    }
    let issued: Tokens | undefined
    let capturedRefresh: string | undefined
    try {
      await this.withCompany(actor, companyId, async (client) => {
        diagnostic.stage = 'database storage'
        if (await this.read(client, actor, companyId)) throw new LocalQuickBooksError('ALREADY_CONNECTED', 'Disconnect this client before reconnecting.')
        const fingerprint = createHmac('sha256', this.secret).update('ledgerops.local.quickbooks.realm.v1:').update(realmId).digest()
        diagnostic.storageStep = 'realm reservation'
        try {
          await client.query(`INSERT INTO ledgerops_local_quickbooks_connections(firm_id,company_id,realm_fingerprint,protected_tokens)
            VALUES($1,$2,$3,$4)`, [actor.firmId, companyId, fingerprint, Buffer.from([0])])
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === '23505'
            && 'constraint' in error && error.constraint === 'ledgerops_local_quickbooks_connections_realm_fingerprint_key') {
            console.error('[local QuickBooks] Sandbox realm is already connected to another client; no token exchange was attempted.')
            throw new LocalQuickBooksError('REALM_IN_USE', 'That Sandbox company is already connected to another client.')
          }
          if (error && typeof error === 'object' && 'code' in error && error.code === '23505'
            && 'constraint' in error && error.constraint === 'ledgerops_local_quickbooks_connections_pkey') {
            console.error('[local QuickBooks] The client already has a Sandbox connection; no token exchange was attempted.')
            throw new LocalQuickBooksError('ALREADY_CONNECTED', 'Disconnect this client before reconnecting.')
          }
          throw error
        }
        diagnostic.stage = 'token exchange'
        let tokens: Tokens
        try {
          tokens = await this.exchangeCode(code, state, nonce, realmId, actor.firmId, companyId, (value) => { capturedRefresh = value })
        } catch {
          if (capturedRefresh) {
            try { await this.revoke(capturedRefresh) } catch {
              throw new LocalQuickBooksError('UNAVAILABLE', 'Sandbox authorization failed and revocation was not confirmed. Revoke access in Intuit before retrying.')
            }
            throw new LocalQuickBooksError('UNAVAILABLE', 'Sandbox authorization could not be verified. Authorization was revoked.')
          }
          throw new LocalQuickBooksError('UNAVAILABLE', 'Sandbox authorization could not be verified and revocation was not confirmed. Revoke access in Intuit before retrying.')
        }
        issued = tokens
        try {
          diagnostic.stage = 'company verification'
          const response = await this.request(`${sandboxOrigin}/v3/company/${realmId}/companyinfo/${realmId}?minorversion=75`, {
            headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' },
          })
          if (!response.ok) {
            console.error(`[local QuickBooks] Sandbox company verification was rejected (HTTP ${response.status}).`)
            throw new Error('Sandbox company verification failed.')
          }
          const result: unknown = await response.json()
          // CompanyInfo.Id is an entity ID; the token-authorized request is scoped to the OAuth realm.
          if (!isObject(result) || !isObject(result.CompanyInfo)
            || typeof result.CompanyInfo.Id !== 'string' || !result.CompanyInfo.Id.trim()) {
            console.error('[local QuickBooks] Sandbox company response was invalid.')
            throw new Error('Invalid Sandbox company response.')
          }
          await this.write(client, tokens, actor, (next) => {
            diagnostic.stage = next
            if (next === 'database storage') diagnostic.storageStep = 'token update'
          })
          diagnostic.storageStep = 'transaction commit'
        } catch {
          try { await this.revoke(tokens.refreshToken) } catch {
            issued = undefined
            throw new LocalQuickBooksError('UNAVAILABLE', 'Sandbox connection failed and authorization revocation was not confirmed. Revoke access in Intuit before retrying.')
          }
          issued = undefined
          throw new LocalQuickBooksError('UNAVAILABLE', 'Sandbox connection could not be confirmed. Authorization was revoked; remove any local connection before retrying.')
        }
      })
    } catch (error) {
      console.error(`[local QuickBooks] Sandbox connection failed at stage: ${diagnostic.stage}.`)
      if (diagnostic.stage === 'database storage') console.error(`[local QuickBooks] Database storage step: ${diagnostic.storageStep}.`)
      if (!issued) throw error
      throw new LocalQuickBooksError('UNAVAILABLE', 'Sandbox connection storage was not confirmed. Revoke access in Intuit and remove any local connection before retrying.')
    }
  }

  async disconnect(actor: CompanyLedgerContextIdentity, companyId: string) {
    let revoked = false
    try {
      await this.withCompany(actor, companyId, async (client) => {
        const tokens = await this.read(client, actor, companyId)
        if (!tokens) throw new LocalQuickBooksError('NOT_CONNECTED', 'This client is not connected.')
        try { await this.revoke(tokens.refreshToken) } catch {
          throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks revocation was not confirmed. The local connection was retained.')
        }
        revoked = true
        await this.setContext(client, actor, companyId)
        const deleted = await client.query('DELETE FROM ledgerops_local_quickbooks_connections WHERE firm_id=$1 AND company_id=$2', [actor.firmId, companyId])
        if (deleted.rowCount !== 1) throw new Error('Local Sandbox connection removal was not confirmed.')
      }, true)
    } catch (error) {
      if (revoked) throw new LocalQuickBooksError('RECONNECT', 'QuickBooks access was revoked, but local removal was not confirmed. Remove the local connection before reconnecting.')
      throw error
    }
  }

  async forget(actor: CompanyLedgerContextIdentity, companyId: string) {
    await this.withCompany(actor, companyId, async (client) => {
      await this.setContext(client, actor, companyId)
      const deleted = await client.query('DELETE FROM ledgerops_local_quickbooks_connections WHERE firm_id=$1 AND company_id=$2', [actor.firmId, companyId])
      if (!deleted.rowCount) throw new LocalQuickBooksError('NOT_CONNECTED', 'This client has no local connection.')
    }, true)
  }

  private validateDraftAccount(accountId: string) {
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(accountId)) throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid review account.')
  }

  private async verifiedFingerprint(client: pg.PoolClient, actor: CompanyLedgerContextIdentity, companyId: string) {
    const tokens = await this.read(client, actor, companyId)
    if (!tokens) throw new LocalQuickBooksError('NOT_CONNECTED', 'This client is not connected.')
    if (!tokens.realmVerified) throw new LocalQuickBooksError('RECONNECT', 'This connection requires verified company binding.')
    const result = await client.query<{ realm_fingerprint: Buffer }>(
      'SELECT realm_fingerprint FROM ledgerops_local_quickbooks_connections WHERE firm_id=$1 AND company_id=$2', [actor.firmId, companyId])
    const fingerprint = result.rows[0]?.realm_fingerprint
    const expected = createHmac('sha256', this.secret).update('ledgerops.local.quickbooks.realm.v1:').update(tokens.realmId).digest()
    if (!Buffer.isBuffer(fingerprint) || fingerprint.length !== expected.length || !timingSafeEqual(fingerprint, expected)) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'The company binding is unavailable.')
    }
    return fingerprint
  }

  async statementImports(actor: CompanyLedgerContextIdentity, companyId: string, accountId: string) {
    this.validateDraftAccount(accountId)
    return this.withCompany(actor, companyId, async (client) => {
      const realm = await this.verifiedFingerprint(client, actor, companyId)
      const result = await client.query(`SELECT id,period_start::text AS "periodStart",period_end::text AS "periodEnd",
        file_name AS "fileName",currency,currency_verified AS "currencyVerified",opening_cents::text AS "openingCents",closing_cents::text AS "closingCents",
        encode(raw_fingerprint,'hex') AS "contentId",mapping,lines,confirmed_overlaps AS "confirmedOverlaps",actor_id AS "actorId",recorded_at AS "recordedAt"
        FROM ledgerops_local_statement_imports WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4
        ORDER BY recorded_at DESC,id DESC LIMIT 1001`, [actor.firmId, companyId, realm, accountId])
      if (result.rows.length > 1000) throw new LocalQuickBooksError('UNAVAILABLE', 'Statement import history exceeds the display limit.')
      const matches = await client.query(`SELECT import_id AS "importId",line_id AS "lineId",version,action,entity,
        transaction_id AS "transactionId",reason,actor_id AS "actorId",recorded_at AS "recordedAt"
        FROM ledgerops_local_statement_matches WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4
        ORDER BY recorded_at DESC,version DESC LIMIT 10001`, [actor.firmId, companyId, realm, accountId])
      if (matches.rows.length > 10000) throw new LocalQuickBooksError('UNAVAILABLE', 'Statement match history exceeds the display limit.')
      return { imports: result.rows, matches: matches.rows }
    })
  }

  async reviewStatementMatch(actor: CompanyLedgerContextIdentity, companyId: string, accountId: string, input: unknown) {
    this.validateDraftAccount(accountId)
    if (!isObject(input) || typeof input.importId !== 'string'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.importId)
      || typeof input.lineId !== 'string' || !/^line-[1-9]\d{0,3}$/.test(input.lineId)
      || typeof input.version !== 'number' || !Number.isSafeInteger(input.version) || input.version < 0 || input.version >= 2147483647
      || (input.action !== 'confirmed' && input.action !== 'removed')
      || typeof input.reason !== 'string' || input.reason.length > 1000
      || (input.action === 'removed' && !input.reason.trim())
      || (input.action === 'confirmed' && (typeof input.entity !== 'string'
        || !statementMatchEntities.some((entity) => entity === input.entity)
        || typeof input.transactionId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(input.transactionId)))) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid statement match review.')
    }
    const request = {
      importId: input.importId, lineId: input.lineId, version: input.version, action: input.action, reason: input.reason.trim(),
      entity: typeof input.entity === 'string' ? input.entity : '',
      transactionId: typeof input.transactionId === 'string' ? input.transactionId : '',
    }
    const write = async (client: pg.PoolClient, tokens?: Tokens) => {
      const realm = await this.verifiedFingerprint(client, actor, companyId)
      const scope = [actor.firmId, companyId, realm, accountId, request.importId, request.lineId]
      const source = await client.query<{ lines: unknown; currency: string }>(`SELECT lines,currency FROM ledgerops_local_statement_imports
        WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4 AND id=$5`, scope.slice(0, 5))
      const lines = source.rows[0]?.lines
      const line = Array.isArray(lines) ? lines.find((item: unknown) => isObject(item) && item.id === request.lineId) : undefined
      if (!isObject(line) || typeof line.date !== 'string' || typeof line.amountCents !== 'number'
        || !Number.isSafeInteger(line.amountCents) || line.amountCents <= 0) {
        throw new LocalQuickBooksError('UNAVAILABLE', 'The imported statement line is unavailable.')
      }
      const previous = await client.query<{ version: number; action: string; entity: string; transaction_id: string }>(`SELECT version,action,entity,transaction_id
        FROM ledgerops_local_statement_matches WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4 AND import_id=$5 AND line_id=$6
        ORDER BY version DESC LIMIT 1`, scope)
      const latest = previous.rows[0]
      if ((latest?.version ?? 0) !== request.version
        || (request.action === 'confirmed' ? latest?.action === 'confirmed' : latest?.action !== 'confirmed')) {
        throw new LocalQuickBooksError('CONFLICT', 'The statement match changed. Reload the review before saving.')
      }
      const count = await client.query<{ total: number }>(`SELECT count(*)::int AS total FROM ledgerops_local_statement_matches
        WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4`, scope.slice(0, 4))
      if (count.rows[0].total >= 10000) throw new LocalQuickBooksError('UNAVAILABLE', 'Statement match history reached the 10,000-event limit; no review was saved.')
      let entity = request.entity
      let transactionId = request.transactionId
      if (request.action === 'confirmed') {
        if (!tokens) throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks verification is unavailable.')
        const duplicate = await client.query(`SELECT 1 FROM (
          SELECT DISTINCT ON (import_id,line_id) import_id,line_id,action,entity,transaction_id
          FROM ledgerops_local_statement_matches WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4
          ORDER BY import_id,line_id,version DESC
        ) latest WHERE action='confirmed' AND entity=$5 AND transaction_id=$6 LIMIT 1`,
        [actor.firmId, companyId, realm, accountId, entity, transactionId])
        if (duplicate.rowCount) throw new LocalQuickBooksError('CONFLICT', 'That QuickBooks transaction is already matched to another statement line.')
        const url = new URL(`${sandboxOrigin}/v3/company/${tokens.realmId}/query`)
        url.search = new URLSearchParams({ query: `SELECT * FROM ${entity} WHERE Id = '${transactionId}'`, minorversion: '75' }).toString()
        const response = await this.request(url.toString(), { headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' } })
        if (!response.ok) throw new LocalQuickBooksError('UNAVAILABLE', 'The QuickBooks transaction could not be verified.')
        const body: unknown = await response.json()
        const found = isObject(body) && isObject(body.QueryResponse) ? body.QueryResponse[entity] : undefined
        if (!Array.isArray(found) || found.length !== 1 || !isObject(found[0])) {
          throw new LocalQuickBooksError('UNAVAILABLE', 'The QuickBooks transaction is unavailable.')
        }
        const item = found[0]
        const amount = typeof item.TotalAmt === 'number' ? item.TotalAmt : item.Amount
        const cents = typeof amount === 'number' && Number.isFinite(amount) ? parseMoneyToCents(String(amount)) : null
        if (item.Id !== transactionId || item.TxnDate !== line.date || cents === null || Math.abs(cents) !== line.amountCents
          || reference(item.CurrencyRef, 'value') !== source.rows[0].currency || !recordDetails(item).accountIds.includes(accountId)) {
          throw new LocalQuickBooksError('CONFLICT', 'The QuickBooks transaction no longer matches the statement evidence. Reload candidates.')
        }
      } else {
        entity = latest.entity
        transactionId = latest.transaction_id
      }
      const version = request.version + 1
      await client.query(`INSERT INTO ledgerops_local_statement_matches
        (firm_id,company_id,realm_fingerprint,account_id,import_id,line_id,version,action,entity,transaction_id,reason,actor_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [...scope, version, request.action, entity, transactionId, request.reason, actor.userId])
      return { version }
    }
    return request.action === 'confirmed'
      ? this.readSandbox(actor, companyId, (tokens, client) => write(client, tokens))
      : this.withCompany(actor, companyId, (client) => write(client))
  }

  async importStatement(actor: CompanyLedgerContextIdentity, companyId: string, accountId: string, input: unknown, preview: boolean) {
    this.validateDraftAccount(accountId)
    if (!isObject(input) || !isObject(input.statement) || !Array.isArray(input.confirmedOverlaps)
      || input.confirmedOverlaps.length > 1000 || !input.confirmedOverlaps.every((item: unknown) =>
        typeof item === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(item))
      || new Set(input.confirmedOverlaps).size !== input.confirmedOverlaps.length) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid statement import request.')
    }
    const confirmedOverlaps = input.confirmedOverlaps.filter((item): item is string => typeof item === 'string')
    let statement: ReturnType<typeof validateStatementImport>
    try { statement = validateStatementImport(input.statement) }
    catch (error) {
      throw new LocalQuickBooksError('UNAVAILABLE', error instanceof Error ? error.message : 'Invalid statement.')
    }
    const raw = createHash('sha256').update(statement.csv).digest()
    const normalized = createHash('sha256').update(JSON.stringify([
      statement.periodStart, statement.periodEnd, statement.currency, statement.opening, statement.closing,
      statement.lines.map((line) => JSON.stringify([line.date, line.description, line.amountCents, line.direction])).sort(),
    ])).digest()
    return this.readSandbox(actor, companyId, async (tokens, client) => {
      const realm = await this.verifiedFingerprint(client, actor, companyId)
      const url = new URL(`${sandboxOrigin}/v3/company/${tokens.realmId}/query`)
      url.search = new URLSearchParams({ query: `SELECT * FROM Account WHERE Id = '${accountId}'`, minorversion: '75' }).toString()
      const response = await this.request(url.toString(), { headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' } })
      if (!response.ok) throw new LocalQuickBooksError('UNAVAILABLE', 'The selected QuickBooks account could not be verified.')
      const body: unknown = await response.json()
      const accounts = isObject(body) && isObject(body.QueryResponse) ? body.QueryResponse.Account : undefined
      if (!Array.isArray(accounts) || accounts.length !== 1 || !isObject(accounts[0])
        || accounts[0].Id !== accountId || !['Bank', 'Credit Card'].includes(String(accounts[0].AccountType))) {
        throw new LocalQuickBooksError('UNAVAILABLE', 'Select a bank or credit card account belonging to this client.')
      }
      const accountCurrency = reference(accounts[0].CurrencyRef, 'value')
      if (accountCurrency && accountCurrency !== statement.currency) {
        throw new LocalQuickBooksError('UNAVAILABLE', 'The statement currency does not match the selected account.')
      }
      const scope = [actor.firmId, companyId, realm, accountId]
      const count = await client.query<{ total: number }>(`SELECT count(*)::int AS total FROM ledgerops_local_statement_imports
        WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4`, scope)
      if (count.rows[0].total >= 1000) throw new LocalQuickBooksError('UNAVAILABLE', 'Statement import history reached the 1,000-import limit; no statement was saved.')
      const duplicate = await client.query(`SELECT 1 FROM ledgerops_local_statement_imports
        WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4
        AND normalized_fingerprint=$5 LIMIT 1`, [...scope, normalized])
      if (duplicate.rowCount) throw new LocalQuickBooksError('CONFLICT', 'This statement has already been imported for this account.')
      const overlaps = await client.query<{ id: string; periodStart: string; periodEnd: string }>(`SELECT id,
        period_start::text AS "periodStart",period_end::text AS "periodEnd"
        FROM ledgerops_local_statement_imports WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4
        AND period_start <= $6::date AND period_end >= $5::date ORDER BY id LIMIT 1001`,
      [...scope, statement.periodStart, statement.periodEnd])
      if (overlaps.rows.length > 1000) throw new LocalQuickBooksError('UNAVAILABLE', 'Too many overlapping statement imports to verify safely.')
      if (preview) return { overlaps: overlaps.rows, balancesVerified: statement.balancesVerified, accountCurrencyVerified: Boolean(accountCurrency) }
      if (!accountCurrency && input.confirmedCurrencyUnverified !== true) {
        throw new LocalQuickBooksError('CONFLICT', 'Confirm the statement currency manually; QuickBooks did not provide the account currency.')
      }
      const confirmed = [...confirmedOverlaps].sort()
      if (JSON.stringify(confirmed) !== JSON.stringify(overlaps.rows.map((row) => row.id))) {
        throw new LocalQuickBooksError('CONFLICT', 'Overlapping statements changed or were not confirmed. Preview again before importing.')
      }
      const id = randomUUID()
      await client.query(`INSERT INTO ledgerops_local_statement_imports
        (id,firm_id,company_id,realm_fingerprint,account_id,period_start,period_end,raw_fingerprint,normalized_fingerprint,
         file_name,currency,currency_verified,opening_cents,closing_cents,mapping,lines,confirmed_overlaps,actor_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb,$18)`,
      [id, ...scope, statement.periodStart, statement.periodEnd, raw, normalized, statement.fileName, statement.currency,
        Boolean(accountCurrency), statement.opening, statement.closing, JSON.stringify(statement.mapping), JSON.stringify(statement.lines),
        JSON.stringify(confirmed), actor.userId])
      return { id }
    })
  }

  async reconciliationHistory(actor: CompanyLedgerContextIdentity, companyId: string, accountId: string) {
    this.validateDraftAccount(accountId)
    return this.withCompany(actor, companyId, async (client) => {
      const fingerprint = await this.verifiedFingerprint(client, actor, companyId)
      const result = await client.query(`SELECT period_start::text AS "periodStart", period_end::text AS "periodEnd",
        version,statement_balance AS statement,checked,actor_id AS "actorId",recorded_at AS "recordedAt"
        FROM ledgerops_local_qb_reconciliation_history
        WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4
        ORDER BY period_end DESC,period_start DESC,version DESC LIMIT 10000`, [actor.firmId, companyId, fingerprint, accountId])
      if (result.rows.length === 10000) throw new LocalQuickBooksError('UNAVAILABLE', 'Reconciliation history exceeds the display limit.')
      return { events: result.rows }
    })
  }

  async saveReconciliationPeriod(actor: CompanyLedgerContextIdentity, companyId: string, accountId: string, draft: unknown) {
    this.validateDraftAccount(accountId)
    if (!isObject(draft) || Object.keys(draft).some((key) => !['periodStart', 'periodEnd', 'statement', 'checked', 'version'].includes(key))
      || typeof draft.periodStart !== 'string' || !validDate(draft.periodStart)
      || typeof draft.periodEnd !== 'string' || !validDate(draft.periodEnd) || draft.periodStart > draft.periodEnd
      || typeof draft.statement !== 'string' || draft.statement.length > 32
      || (draft.statement !== '' && parseMoneyToCents(draft.statement) === null)
      || !validReviewChecks(draft.checked) || typeof draft.version !== 'number'
      || !Number.isSafeInteger(draft.version) || draft.version < 0 || draft.version >= 2147483647) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid reconciliation period draft.')
    }
    return this.withCompany(actor, companyId, async (client) => {
      const fingerprint = await this.verifiedFingerprint(client, actor, companyId)
      const scope = [actor.firmId, companyId, fingerprint, accountId, draft.periodStart, draft.periodEnd]
      const current = await client.query<{ version: number }>(`SELECT version FROM ledgerops_local_qb_reconciliation_history
        WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND account_id=$4 AND period_start=$5 AND period_end=$6
        ORDER BY version DESC LIMIT 1`, scope)
      if ((current.rows[0]?.version ?? 0) !== draft.version) throw new LocalQuickBooksError('CONFLICT', 'This period changed elsewhere. Reload before saving.')
      const version = draft.version + 1
      await client.query(`INSERT INTO ledgerops_local_qb_reconciliation_history
        (firm_id,company_id,realm_fingerprint,account_id,period_start,period_end,version,statement_balance,checked,actor_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
      [...scope, version, draft.statement, JSON.stringify(draft.checked), actor.userId])
      return { version }
    })
  }

  async reviewDraft(actor: CompanyLedgerContextIdentity, companyId: string, accountId: string) {
    this.validateDraftAccount(accountId)
    return this.withCompany(actor, companyId, async (client) => {
      const tokens = await this.read(client, actor, companyId)
      if (!tokens) throw new LocalQuickBooksError('NOT_CONNECTED', 'This client is not connected.')
      if (!tokens.realmVerified) throw new LocalQuickBooksError('RECONNECT', 'This connection requires verified company binding.')
      const result = await client.query<{ statement_date: string; statement_balance: string; checked: string[]; version: number }>(
        `SELECT statement_date,statement_balance,checked,version FROM ledgerops_local_quickbooks_review_drafts
         WHERE firm_id=$1 AND company_id=$2 AND account_id=$3`, [actor.firmId, companyId, accountId])
      const row = result.rows[0]
      return row ? { statementDate: row.statement_date, statement: row.statement_balance, checked: row.checked, version: row.version }
        : { statementDate: '', statement: '', checked: [], version: 0 }
    })
  }

  async saveReviewDraft(actor: CompanyLedgerContextIdentity, companyId: string, accountId: string, draft: unknown) {
    this.validateDraftAccount(accountId)
    if (!isObject(draft) || Object.keys(draft).some((key) => !['statementDate', 'statement', 'checked', 'version'].includes(key))
      || typeof draft.statementDate !== 'string' || (draft.statementDate !== '' && !validDate(draft.statementDate))
      || typeof draft.statement !== 'string' || draft.statement.length > 32 || (draft.statement !== '' && parseMoneyToCents(draft.statement) === null)
      || !validReviewChecks(draft.checked)
      || typeof draft.version !== 'number' || !Number.isSafeInteger(draft.version) || draft.version < 0 || draft.version >= 2147483647) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid reconciliation review draft.')
    }
    return this.withCompany(actor, companyId, async (client) => {
      const tokens = await this.read(client, actor, companyId)
      if (!tokens) throw new LocalQuickBooksError('NOT_CONNECTED', 'This client is not connected.')
      if (!tokens.realmVerified) throw new LocalQuickBooksError('RECONNECT', 'This connection requires verified company binding.')
      const parameters = [actor.firmId, companyId, accountId, draft.statementDate, draft.statement, JSON.stringify(draft.checked), draft.version]
      const result = draft.version === 0
        ? await client.query(`INSERT INTO ledgerops_local_quickbooks_review_drafts
            (firm_id,company_id,account_id,statement_date,statement_balance,checked,version)
            VALUES($1,$2,$3,$4,$5,$6::jsonb,1) ON CONFLICT DO NOTHING RETURNING version`, parameters.slice(0, 6))
        : await client.query(`UPDATE ledgerops_local_quickbooks_review_drafts
            SET statement_date=$4,statement_balance=$5,checked=$6::jsonb,version=version+1
            WHERE firm_id=$1 AND company_id=$2 AND account_id=$3 AND version=$7 RETURNING version`, parameters)
      if (!result.rowCount) throw new LocalQuickBooksError('CONFLICT', 'This draft changed elsewhere. Reload it before saving.')
      return { version: result.rows[0].version as number }
    })
  }

  private validateReviewPeriod(period: string) {
    const parsed = parsePeriodKey(period)
    if (!parsed) throw new LocalQuickBooksError('UNAVAILABLE', 'Select a valid review month.')
    const end = periodEnd(parsed)
    if (end >= new Date(this.now()).toISOString().slice(0, 10)) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'The review month has not ended.')
    }
    return { start: `${period}-01`, end }
  }

  private async statementEvidence(tokens: Tokens, period: string): Promise<StatementEvidence> {
    const { start, end } = this.validateReviewPeriod(period)
    const scan = async () => {
      const sourceCounts: Record<string, number> = {}
      const records: Record<string, { id: string; version: string; content: string }[]> = {}
      let total = 0
      for (const entity of localQuickBooksEntities) {
        const count = await this.queryCount(tokens, entity)
        total += count
        if (total > 10000) throw new LocalQuickBooksError('UNAVAILABLE', 'Review evidence exceeds the 10,000-record safety limit.')
        sourceCounts[entity] = count
        const seen = new Set<string>()
        const versions: { id: string; version: string; content: string }[] = []
        while (versions.length < count) {
          const page = await this.queryPage(tokens, entity, versions.length + 1)
          if (page.length !== Math.min(100, count - versions.length)) {
            throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks records changed or were incomplete during review. Retry.')
          }
          for (const item of page) {
            if (seen.has(item.Id) || typeof item.SyncToken !== 'string' || !/^\d{1,32}$/.test(item.SyncToken)) {
              throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks record identities or versions are incomplete or inconsistent.')
            }
            seen.add(item.Id)
            versions.push({ id: item.Id, version: item.SyncToken, content: createHash('sha256').update(JSON.stringify(item)).digest('hex') })
          }
        }
        if (await this.queryCount(tokens, entity) !== count) {
          throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks record counts changed during review. Retry.')
        }
        records[entity] = versions
      }
      const profit = await this.readReport(tokens, 'profit-loss', start, end)
      const balance = await this.readReport(tokens, 'balance-sheet', start, end)
      const withoutTime = (report: typeof profit) => {
        const { Time: _time, ...header } = report.Header
        return { ...report, Header: header }
      }
      return { sourceCounts, records, profit: withoutTime(profit), balance: withoutTime(balance) }
    }
    const first = await scan()
    const second = await scan()
    const snapshot = JSON.stringify(first)
    if (snapshot !== JSON.stringify(second)) throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks source records changed during review. Retry.')
    let profit
    let balance
    try {
      profit = parseQbReport('profit-loss', 'Profit and Loss', first.profit as QbReportJson, { start, end })
      balance = parseQbReport('balance-sheet', 'Balance Sheet', first.balance as QbReportJson, { end })
    } catch {
      throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks financial report evidence could not be interpreted.')
    }
    if (profit.meta?.start !== start || profit.meta.end !== end || balance.meta?.end !== end
      || profit.meta.currency !== 'USD' || balance.meta.currency !== 'USD'
      || profit.meta.basis !== 'Accrual' || balance.meta.basis !== 'Accrual') {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Report dates, currencies or accounting basis cannot be verified.')
    }
    const facts = statementFacts(profit, balance, figureFrom(profit, /^net (income|profit)/), figureFrom(balance, /^total assets/))
    if (facts.failed.length || facts.unavailable.length || facts.netIncomeCents === null || facts.totalAssetsCents === null) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Required financial report checks are missing or inconsistent.')
    }
    return { fingerprint: createHash('sha256').update(snapshot).digest('hex'), period, sourceCounts: first.sourceCounts,
      netIncomeCents: facts.netIncomeCents, totalAssetsCents: facts.totalAssetsCents,
      checks: [profit, balance].flatMap((report) => report.checks.map((check) =>
        ({ report: report.title, label: check.label, detail: check.detail }))) }
  }

  private async reviewEvents(client: pg.PoolClient, actor: CompanyLedgerContextIdentity, companyId: string, fingerprint: Buffer, period: string) {
    const result = await client.query(`SELECT version,action,actor_id AS "actorId",recorded_at AS "recordedAt",
      fingerprint,evidence,note FROM ledgerops_local_qb_review_history
      WHERE firm_id=$1 AND company_id=$2 AND realm_fingerprint=$3 AND period=$4 AND step='statements'
      ORDER BY version DESC LIMIT 10000`, [actor.firmId, companyId, fingerprint, period])
    if (result.rows.length === 10000) throw new LocalQuickBooksError('UNAVAILABLE', 'Review history exceeds the display limit.')
    return result.rows as { version: number; action: 'signed' | 'reopened'; actorId: string; recordedAt: Date; fingerprint: string; evidence: StatementEvidence; note: string }[]
  }

  async statementReview(actor: CompanyLedgerContextIdentity, companyId: string, period: string) {
    this.validateReviewPeriod(period)
    return this.readSandbox(actor, companyId, async (tokens, client) => {
      const realm = await this.verifiedFingerprint(client, actor, companyId)
      const history = await this.reviewEvents(client, actor, companyId, realm, period)
      const evidence = await this.statementEvidence(tokens, period)
      const latest = history[0]
      return { evidence, history, state: latest?.action !== 'signed' ? 'open'
        : latest.fingerprint === evidence.fingerprint ? 'current' : 'stale' }
    })
  }

  async statementReviewHistory(actor: CompanyLedgerContextIdentity, companyId: string, period: string) {
    this.validateReviewPeriod(period)
    return this.withCompany(actor, companyId, async (client) => {
      const realm = await this.verifiedFingerprint(client, actor, companyId)
      return { history: await this.reviewEvents(client, actor, companyId, realm, period) }
    })
  }

  async signStatementReview(actor: CompanyLedgerContextIdentity, companyId: string, period: string, input: unknown) {
    this.validateReviewPeriod(period)
    if (!isObject(input) || Object.keys(input).some((key) => !['fingerprint', 'version', 'note'].includes(key))
      || typeof input.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(input.fingerprint)
      || typeof input.version !== 'number' || !Number.isSafeInteger(input.version) || input.version < 0 || input.version >= 2147483647
      || typeof input.note !== 'string' || input.note.length > 1000) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid review confirmation.')
    }
    const note = input.note.trim()
    return this.readSandbox(actor, companyId, async (tokens, client) => {
      const realm = await this.verifiedFingerprint(client, actor, companyId)
      const history = await this.reviewEvents(client, actor, companyId, realm, period)
      const latest = history[0]
      if ((latest?.version ?? 0) !== input.version || latest?.action === 'signed') {
        throw new LocalQuickBooksError('CONFLICT', 'The review changed or must be reopened before signing.')
      }
      const evidence = await this.statementEvidence(tokens, period)
      if (evidence.fingerprint !== input.fingerprint) throw new LocalQuickBooksError('CONFLICT', 'Source records changed. Review the refreshed evidence before signing.')
      const version = input.version + 1
      await client.query(`INSERT INTO ledgerops_local_qb_review_history
        (firm_id,company_id,realm_fingerprint,period,step,version,action,actor_id,fingerprint,evidence,note)
        VALUES($1,$2,$3,$4,'statements',$5,'signed',$6,$7,$8::jsonb,$9)`,
      [actor.firmId, companyId, realm, period, version, actor.userId, evidence.fingerprint, JSON.stringify(evidence), note])
      return { version }
    })
  }

  async reopenStatementReview(actor: CompanyLedgerContextIdentity, companyId: string, period: string, input: unknown) {
    this.validateReviewPeriod(period)
    if (!isObject(input) || Object.keys(input).some((key) => !['version', 'reason'].includes(key))
      || typeof input.version !== 'number' || !Number.isSafeInteger(input.version) || input.version < 1 || input.version >= 2147483647
      || typeof input.reason !== 'string' || input.reason.trim().length < 5 || input.reason.length > 1000) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'A review version and reopening reason are required.')
    }
    const reason = input.reason.trim()
    return this.withCompany(actor, companyId, async (client) => {
      const realm = await this.verifiedFingerprint(client, actor, companyId)
      const history = await this.reviewEvents(client, actor, companyId, realm, period)
      const latest = history[0]
      if (!latest || latest.version !== input.version || latest.action !== 'signed') {
        throw new LocalQuickBooksError('CONFLICT', 'The review changed or is not signed. Reload before reopening.')
      }
      const version = input.version + 1
      await client.query(`INSERT INTO ledgerops_local_qb_review_history
        (firm_id,company_id,realm_fingerprint,period,step,version,action,actor_id,fingerprint,evidence,note)
        VALUES($1,$2,$3,$4,'statements',$5,'reopened',$6,$7,$8::jsonb,$9)`,
      [actor.firmId, companyId, realm, period, version, actor.userId, latest.fingerprint, JSON.stringify(latest.evidence), reason])
      return { version }
    })
  }

  async query(actor: CompanyLedgerContextIdentity, companyId: string, entity: LocalQuickBooksEntity, start: number) {
    if (!localQuickBooksEntities.includes(entity) || !Number.isSafeInteger(start) || start < 1 || start > 1000000) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid Sandbox query.')
    }
    return this.readSandbox(actor, companyId, async (tokens) => {
      const items = await this.queryPage(tokens, entity, start)
      return { items: items.map((item) => ({
        id: item.Id,
        name: typeof item.Name === 'string' ? item.Name : '',
        date: typeof item.TxnDate === 'string' ? item.TxnDate : '',
        documentNumber: typeof item.DocNumber === 'string' ? item.DocNumber : '',
        amount: typeof item.TotalAmt === 'number' && Number.isFinite(item.TotalAmt) ? item.TotalAmt
          : typeof item.Amount === 'number' && Number.isFinite(item.Amount) ? item.Amount : null,
        accountType: typeof item.AccountType === 'string' ? item.AccountType : '',
        counterparty: reference(item.CustomerRef, 'name') || reference(item.VendorRef, 'name') || reference(item.EntityRef, 'name'),
        dueDate: typeof item.DueDate === 'string' ? item.DueDate : '',
        balance: typeof item.Balance === 'number' && Number.isFinite(item.Balance) ? item.Balance : null,
        ...recordDetails(item),
      })), hasMore: items.length === 100 }
    })
  }

  private async queryPage(tokens: Tokens, entity: LocalQuickBooksEntity, start: number): Promise<(Record<string, unknown> & { Id: string })[]> {
      const url = new URL(`${sandboxOrigin}/v3/company/${tokens.realmId}/query`)
      const filter = entity === 'Account' ? ' WHERE Active IN (true, false)' : ''
      url.search = new URLSearchParams({ query: `SELECT * FROM ${entity}${filter} ORDERBY Id STARTPOSITION ${start} MAXRESULTS 100`, minorversion: '75' }).toString()
      const response = await this.request(url.toString(), { headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' } })
      if (!response.ok) throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox could not return these records.')
      const body: unknown = await response.json()
      if (!isObject(body) || !isObject(body.QueryResponse)) throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox returned an invalid response.')
      const entries = body.QueryResponse[entity]
      let items: Record<string, unknown>[]
      if (entries === undefined) items = []
      else if (Array.isArray(entries) && entries.every(isObject)) items = entries
      else throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox returned invalid records.')
      if (!items.every((item): item is Record<string, unknown> & { Id: string } => typeof item.Id === 'string' && Boolean(item.Id.trim()))) {
        throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox returned a record without an identifier.')
      }
      if (items.length > 100) throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox returned an invalid page size.')
      return items
  }

  async count(actor: CompanyLedgerContextIdentity, companyId: string, entity: LocalQuickBooksEntity) {
    if (!localQuickBooksEntities.includes(entity)) throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid Sandbox query.')
    return this.readSandbox(actor, companyId, async (tokens) => ({ count: await this.queryCount(tokens, entity) }))
  }

  private async queryCount(tokens: Tokens, entity: LocalQuickBooksEntity) {
      const url = new URL(`${sandboxOrigin}/v3/company/${tokens.realmId}/query`)
      const filter = entity === 'Account' ? ' WHERE Active IN (true, false)' : ''
      url.search = new URLSearchParams({ query: `SELECT COUNT(*) FROM ${entity}${filter}`, minorversion: '75' }).toString()
      const response = await this.request(url.toString(), { headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' } })
      if (!response.ok) throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox could not verify the record count.')
      const body: unknown = await response.json()
      const count = isObject(body) && isObject(body.QueryResponse) ? body.QueryResponse.totalCount : undefined
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 50000) {
        throw new LocalQuickBooksError('UNAVAILABLE', 'The record count is unavailable or exceeds 50,000; a complete paginated list cannot be verified.')
      }
      return count
  }

  async report(actor: CompanyLedgerContextIdentity, companyId: string, report: LocalQuickBooksReport, start: string, end: string) {
    if (!Object.hasOwn(localQuickBooksReports, report) || !validDate(start) || !validDate(end) || start > end) {
      throw new LocalQuickBooksError('UNAVAILABLE', 'Invalid Sandbox report or dates.')
    }
    return this.readSandbox(actor, companyId, (tokens) => this.readReport(tokens, report, start, end))
  }

  private async readReport(tokens: Tokens, report: LocalQuickBooksReport, start: string, end: string) {
      const url = new URL(`${sandboxOrigin}/v3/company/${tokens.realmId}/reports/${localQuickBooksReports[report]}`)
      if (report === 'ar-aging' || report === 'ap-aging') url.searchParams.set('report_date', end)
      else { url.searchParams.set('start_date', start); url.searchParams.set('end_date', end) }
      if (report === 'profit-loss' || report === 'balance-sheet' || report === 'cash-flow') url.searchParams.set('accounting_method', 'Accrual')
      url.searchParams.set('minorversion', '75')
      const response = await this.request(url.toString(), { headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' } })
      if (!response.ok) throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox could not return this report.')
      const body: unknown = await response.json()
      if (!isObject(body) || !isObject(body.Header) || !isObject(body.Columns) || !isObject(body.Rows)) {
        throw new LocalQuickBooksError('UNAVAILABLE', 'QuickBooks Sandbox returned an invalid report.')
      }
      return { Header: body.Header, Columns: body.Columns, Rows: body.Rows }
  }

  private async readSandbox<T>(actor: CompanyLedgerContextIdentity, companyId: string, work: (tokens: Tokens, client: pg.PoolClient) => Promise<T>): Promise<T> {
    let rotated = false
    let result: { value: T } | { error: unknown }
    try {
      result = await this.withCompany(actor, companyId, async (client) => {
        let tokens = await this.read(client, actor, companyId)
        if (!tokens) throw new LocalQuickBooksError('NOT_CONNECTED', 'This client is not connected.')
        if (tokens.realmVerified !== true) throw new LocalQuickBooksError('RECONNECT', 'This connection predates verified company binding. Disconnect and reauthorize before loading records.')
        if (tokens.expiresAt <= this.now() + 60000) {
          try {
            tokens = { ...await this.tokenRequest(new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken }), actor.firmId, companyId, tokens.realmId), realmVerified: true }
          } catch {
            throw new LocalQuickBooksError('RECONNECT', 'QuickBooks token refresh was not confirmed. Revoke access in Intuit and remove the local connection before reconnecting.')
          }
          rotated = true
          await this.write(client, tokens, actor)
        }
        try { return { value: await work(tokens, client) } }
        catch (error) { return { error } }
      })
    } catch (error) {
      if (rotated) throw new LocalQuickBooksError('RECONNECT', 'The rotated token could not be saved reliably. Revoke access in Intuit and remove the local connection before reconnecting.')
      throw error
    }
    if ('error' in result) throw result.error
    return result.value
  }
}
