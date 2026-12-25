import { randomUUID } from 'node:crypto'
import pg from 'pg'
import {
  MAX_COMPANY_JOURNAL_TOTAL_CENTS,
  validJournalReference,
  validateCompanyJournalDraft,
  type CompanyAccountingPeriod,
  type CompanyJournalEntry,
  type CompanyJournalLine,
  type CompanyLedgerAccount,
  type CompanyLedgerSnapshot,
  type CompanyJournalDraftResult,
} from '../shared/companyLedger.js'
import { isValidIsoDate } from '../shared/period.js'
import { validJournalAuditCursor, type JournalAuditCursor } from '../shared/journalAudit.js'
import { validateAccountInput, type AccountInput } from '../shared/companyAccounts.js'
import { SESSION_ABSOLUTE_MS } from './config.js'
import {
  COMPANY_LEDGER_CONTEXT_SETTING,
  companyLedgerContextSecret,
  createCompanyLedgerContextToken,
} from './companyLedgerContext.js'
import { assertCompanyLedgerRuntimeRole } from './companyLedgerDatabase.js'
import { validateOwnerIdentity } from './ownerMembership.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const periodKeyPattern = /^[0-9]{4}-(0[1-9]|1[0-2])$/
const maxJournalLines = 200
const maxPeriodProvisionMonths = 120

export type CompanyLedgerActor = {
  readonly __companyLedgerActor: unique symbol
}

type ActorIdentity = Readonly<{
  issuer: string
  subject: string
  firmId: string
  userId: string
  expiresAt: number
  name: string | null
}>

const issuedActors = new WeakMap<object, ActorIdentity>()

type AuthenticatedSession = {
  user?: { sub?: unknown; name?: unknown }
  ownerIdentity?: { issuer?: unknown; firmId?: unknown; userId?: unknown }
  authenticatedAt?: unknown
}

export class CompanyLedgerServiceError extends Error {
  constructor(
    readonly code: 'INVALID' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'UNAVAILABLE',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'CompanyLedgerServiceError'
  }
}

export type JournalLineInput = {
  accountId: string
  debitCents: number
  creditCents: number
  memo?: string
}

export type CreateJournalDraftInput = {
  date: string
  reference?: string | null
  memo: string
  expectedPeriodVersion: number
  lines: JournalLineInput[]
}

export type EditJournalDraftInput = {
  expectedVersion: number
  date?: string
  expectedPeriodVersion?: number
  reference?: string | null
  memo: string
  lines: JournalLineInput[]
}

export type JournalHistoryCursor = {
  date: string
  id: string
}

export type CompanyLedgerAuditEvent = {
  id: string
  recordId: string
  actorId: string
  actorName: string | null
  action: string
  memo: string | null
  date: string | null
  previousDate: string | null
  reference: string | null
  previousReference: string | null
  reason: string | null
  previousVersion: number | null
  resultingVersion: number
  createdAt: string
  source: 'journal' | 'validation'
  details: Record<string, unknown>
}

function verifiedDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return name.length > 0 && name.length <= 200 && !/[\u0000-\u001f\u007f-\u009f]/.test(name) ? name : null
}

type AuthorizedActor = ActorIdentity & { role: 'owner' | 'bookkeeper' | 'client_viewer' }
type AccountRow = {
  id: string
  code: string
  name: string
  account_class: CompanyLedgerAccount['accountClass']
  status: CompanyLedgerAccount['status']
  version: number
  description?: string
  system_managed?: boolean
  has_journal_references?: boolean
}
type PeriodRow = {
  period_key: string
  period_start: Date | string
  period_end: Date | string
  status: CompanyAccountingPeriod['status']
  version: number
}
type JournalRow = {
  id: string
  period_key: string
  entry_date: Date | string
  memo: string
  reference?: string | null
  status: 'draft' | 'posted' | 'deleted'
  version: number
  created_at: Date | string
  updated_at: Date | string
}
type JournalLineRow = {
  line_id: string
  entry_id: string
  account_id: string
  debit_cents: string | number
  credit_cents: string | number
  memo: string
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseVersion = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value < 2147483647

function assertUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !uuid.test(value)) {
    throw new CompanyLedgerServiceError('INVALID', `Invalid ${label}.`)
  }
}

function dbFailure(error: unknown): CompanyLedgerServiceError | null {
  if (!plainObject(error) || typeof error.code !== 'string') return null
  if (error.code === '42501') {
    return new CompanyLedgerServiceError('FORBIDDEN', 'Company ledger access denied.', { cause: error })
  }
  if (error.code === '23505' || error.code === '40001' || error.code === '40P01') {
    if (error.code === '23505' && error.constraint === 'company_journal_local_reference') {
      return new CompanyLedgerServiceError('CONFLICT', 'This journal reference is already used by this company.')
    }
    if (error.code === '23505' && typeof error.constraint === 'string'
      && (error.constraint === 'company_ledger_accounts_local_name' || error.constraint.includes('normalized_code'))) {
      return new CompanyLedgerServiceError('CONFLICT', 'An account with this number or name already exists.')
    }
    return new CompanyLedgerServiceError('CONFLICT', 'The company ledger changed; reload and retry.')
  }
  if (error.code === '23514' || error.code === '23503' || error.code === '22P02') {
    return new CompanyLedgerServiceError('INVALID', 'The company ledger operation violates a data constraint.')
  }
  if (error.code.startsWith('08') || error.code === '57P01') {
    return new CompanyLedgerServiceError('UNAVAILABLE', 'Company ledger storage is unavailable.')
  }
  return null
}

export function companyLedgerActorFromSession(
  session: unknown,
): CompanyLedgerActor {
  if (!plainObject(session)) {
    throw new CompanyLedgerServiceError('FORBIDDEN', 'A real authenticated session is required.')
  }
  const identity = session as AuthenticatedSession
  const issuer = identity.ownerIdentity?.issuer
  const subject = identity.user?.sub
  const firmId = identity.ownerIdentity?.firmId
  const userId = identity.ownerIdentity?.userId
  const authenticatedAt = identity.authenticatedAt
  const currentTime = Date.now()
  if (typeof issuer !== 'string' || typeof subject !== 'string'
    || typeof firmId !== 'string' || !uuid.test(firmId)
    || typeof userId !== 'string' || !uuid.test(userId)
    || typeof authenticatedAt !== 'number' || !Number.isSafeInteger(authenticatedAt)
    || authenticatedAt <= 0 || authenticatedAt > currentTime
    || currentTime - authenticatedAt >= SESSION_ABSOLUTE_MS) {
    throw new CompanyLedgerServiceError('FORBIDDEN', 'A real authenticated session is required.')
  }
  try {
    validateOwnerIdentity({ issuer, subject })
  } catch {
    throw new CompanyLedgerServiceError('FORBIDDEN', 'A real authenticated session is required.')
  }

  const token = Object.freeze({})
  issuedActors.set(token, Object.freeze({
    issuer,
    subject,
    firmId,
    userId,
    expiresAt: authenticatedAt + SESSION_ABSOLUTE_MS,
    name: verifiedDisplayName(identity.user?.name),
  }))
  return token as CompanyLedgerActor
}

function validateLines(lines: unknown): asserts lines is JournalLineInput[] {
  if (!Array.isArray(lines) || lines.length < 2 || lines.length > maxJournalLines) {
    throw new CompanyLedgerServiceError('INVALID', `A journal must contain 2 to ${maxJournalLines} lines.`)
  }
  for (const line of lines) {
    if (!plainObject(line)
      || Object.keys(line).some((key) => !['accountId', 'debitCents', 'creditCents', 'memo'].includes(key))) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal line.')
    }
    assertUuid(line.accountId, 'account ID')
    if (!Number.isSafeInteger(line.debitCents) || !Number.isSafeInteger(line.creditCents)
      || (line.memo !== undefined && (typeof line.memo !== 'string' || line.memo.length > 1000))) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal line amounts or memo.')
    }
  }
}

function mapAccount(row: AccountRow, scope: ActorIdentity, companyId: string): CompanyLedgerAccount {
  return {
    firmId: scope.firmId,
    companyId,
    id: row.id,
    code: row.code,
    name: row.name,
    accountClass: row.account_class,
    status: row.status,
    version: row.version,
    ...(row.description === undefined ? {} : {
      description: row.description,
      systemManaged: row.system_managed === true,
      hasJournalReferences: row.has_journal_references === true,
    }),
  }
}

function mapPeriod(row: PeriodRow, scope: ActorIdentity, companyId: string): CompanyAccountingPeriod & {
  startDate: string
  endDate: string
} {
  return {
    firmId: scope.firmId,
    companyId,
    key: row.period_key,
    status: row.status,
    version: row.version,
    startDate: isoDate(row.period_start),
    endDate: isoDate(row.period_end),
  }
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function isoDate(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : value
}

function mapLine(row: JournalLineRow, scope: ActorIdentity, companyId: string): CompanyJournalLine {
  const debitCents = Number(row.debit_cents)
  const creditCents = Number(row.credit_cents)
  if (!Number.isSafeInteger(debitCents) || !Number.isSafeInteger(creditCents)
    || debitCents > MAX_COMPANY_JOURNAL_TOTAL_CENTS || creditCents > MAX_COMPANY_JOURNAL_TOTAL_CENTS) {
    throw new CompanyLedgerServiceError('UNAVAILABLE', 'Stored journal amounts are invalid.')
  }
  return {
    firmId: scope.firmId,
    companyId,
    id: row.line_id,
    entryId: row.entry_id,
    accountId: row.account_id,
    debitCents,
    creditCents,
    memo: row.memo,
  }
}

function mapJournal(
  row: JournalRow,
  lines: CompanyJournalLine[],
  scope: ActorIdentity,
  companyId: string,
): CompanyJournalEntry {
  if (row.status === 'deleted') throw new CompanyLedgerServiceError('NOT_FOUND', 'Journal entry unavailable.')
  return {
    firmId: scope.firmId,
    companyId,
    id: row.id,
    periodKey: row.period_key,
    date: isoDate(row.entry_date),
    ...(row.reference !== undefined ? { reference: row.reference } : {}),
    memo: row.memo,
    status: row.status,
    version: row.version,
    lines,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

function periodParts(key: string) {
  if (!periodKeyPattern.test(key)) throw new CompanyLedgerServiceError('INVALID', 'Invalid accounting period.')
  const [yearText, monthText] = key.split('-')
  const year = Number(yearText)
  const month = Number(monthText)
  if (year < 1) throw new CompanyLedgerServiceError('INVALID', 'Invalid accounting period.')
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return { year, month, start: `${yearText}-${monthText}-01`, end: `${yearText}-${monthText}-${String(days).padStart(2, '0')}` }
}

function periodRange(start: string, end: string): string[] {
  const first = periodParts(start)
  const last = periodParts(end)
  const distance = (last.year - first.year) * 12 + last.month - first.month
  if (distance < 0 || distance >= maxPeriodProvisionMonths) {
    throw new CompanyLedgerServiceError('INVALID', `Accounting period provisioning is limited to ${maxPeriodProvisionMonths} consecutive months.`)
  }
  return Array.from({ length: distance + 1 }, (_unused, index) => {
    const serial = first.year * 12 + first.month - 1 + index
    const year = Math.floor(serial / 12)
    const month = serial % 12 + 1
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`
  })
}

export class PostgresCompanyLedgerService {
  private readonly pool: pg.Pool
  private readonly configuredContextSecret?: Buffer

  constructor(
    databaseUrl: string,
    private readonly now: () => Date = () => new Date(),
    contextSecret?: Buffer,
    private readonly localAccountManagement = false,
  ) {
    this.pool = new pg.Pool({ connectionString: databaseUrl })
    this.configuredContextSecret = contextSecret
    this.pool.on('error', () => console.error('[company ledger] idle database connection error; details suppressed.'))
  }

  async close() {
    await this.pool.end()
  }

  private async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      try {
        await assertCompanyLedgerRuntimeRole(client, { localAccountManagement: this.localAccountManagement })
      } catch {
        throw new CompanyLedgerServiceError(
          'UNAVAILABLE',
          'Ledger storage requires a verified least-privilege database role and active posting lock.',
        )
      }
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Company ledger transaction failed and rollback was not confirmed.')
      }
      throw dbFailure(error) ?? error
    } finally {
      client.release()
    }
  }

  private async authorize(
    client: pg.PoolClient,
    actor: CompanyLedgerActor,
    companyId: string,
    write: boolean,
    ownerOnly = false,
  ): Promise<AuthorizedActor> {
    assertUuid(companyId, 'company ID')
    const identity = typeof actor === 'object' && actor !== null ? issuedActors.get(actor) : undefined
    if (!identity || Date.now() >= identity.expiresAt) {
      throw new CompanyLedgerServiceError('FORBIDDEN', 'A real authenticated session is required.')
    }

    const membership = await client.query<{ role: AuthorizedActor['role'] }>(
      `SELECT membership.role
       FROM firm_users users
       JOIN firm_memberships membership ON membership.user_id = users.id
       WHERE users.oidc_issuer = $1 AND users.oidc_subject = $2 AND users.id = $3
         AND membership.firm_id = $4 AND membership.status = 'active'`,
      [identity.issuer, identity.subject, identity.userId, identity.firmId],
    )
    const role = membership.rows[0]?.role
    if (!role || !['owner', 'bookkeeper', 'client_viewer'].includes(role) || (ownerOnly && role !== 'owner')) {
      throw new CompanyLedgerServiceError('FORBIDDEN', 'Company ledger access denied.')
    }

    const grant = await client.query<{ status: string }>(
      `SELECT status FROM client_memberships
       WHERE firm_id = $1 AND client_id = $2 AND user_id = $3`,
      [identity.firmId, companyId, identity.userId],
    )
    if (grant.rows[0]?.status !== 'active') {
      throw new CompanyLedgerServiceError('FORBIDDEN', 'An active company grant is required.')
    }

    const company = await client.query<{ archived: boolean }>(
      'SELECT archived FROM firm_clients WHERE firm_id = $1 AND id = $2',
      [identity.firmId, companyId],
    )
    if (!company.rows[0]) throw new CompanyLedgerServiceError('NOT_FOUND', 'Company unavailable.')
    if (write && company.rows[0].archived) {
      throw new CompanyLedgerServiceError('FORBIDDEN', 'Archived companies are read-only.')
    }
    if (write && role === 'client_viewer') {
      throw new CompanyLedgerServiceError('FORBIDDEN', 'Read-only company members cannot change ledger records.')
    }
    const secret = this.contextSecret()
    const context = createCompanyLedgerContextToken(identity, companyId, secret, this.now().getTime())
    await client.query('SELECT set_config($1, $2, true)', [COMPANY_LEDGER_CONTEXT_SETTING, context])
    const verifiedContext = await client.query<{ claims: Record<string, unknown> | null }>(
      'SELECT ledgerops_company_context_claims() AS claims',
    )
    const claims = verifiedContext.rows[0]?.claims
    if (claims?.firmId !== identity.firmId
      || claims.companyId !== companyId
      || claims.userId !== identity.userId) {
      throw new CompanyLedgerServiceError(
        'UNAVAILABLE',
        'Ledger storage could not verify the signed company context.',
      )
    }
    return { ...identity, role }
  }

  private contextSecret() {
    try {
      return this.configuredContextSecret ?? companyLedgerContextSecret()
    } catch {
      throw new CompanyLedgerServiceError(
        'UNAVAILABLE',
        'Ledger storage requires a configured database-verified company context key.',
      )
    }
  }

  private async audit(
    client: pg.PoolClient,
    actor: AuthorizedActor,
    companyId: string,
    recordType: 'settings' | 'account' | 'period' | 'journal-entry',
    recordId: string,
    action: string,
    previousVersion: number | null,
    resultingVersion: number,
    details: Record<string, unknown>,
  ) {
    await client.query(
      `INSERT INTO company_ledger_audit
       (id, firm_id, company_id, record_type, record_id, actor_id, action, previous_version, resulting_version, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      [
        randomUUID(), actor.firmId, companyId, recordType, recordId, actor.userId, action,
        previousVersion, resultingVersion, JSON.stringify({
          ...details,
          ...(this.localAccountManagement && recordType === 'journal-entry' && actor.name
            ? { actorIdentity: { source: 'oidc-session', name: actor.name } } : {}),
        }),
      ],
    )
  }

  private async loadAccounts(client: pg.PoolClient, actor: AuthorizedActor, companyId: string, lock = false) {
    const result = await client.query<AccountRow>(
      `SELECT a.id, a.code, a.name, a.account_class, a.status, a.version
       ${this.localAccountManagement ? `,
         a.description,
         EXISTS (SELECT 1 FROM ledgerops_local_system_accounts s
           WHERE s.firm_id = a.firm_id AND s.company_id = a.company_id AND s.account_id = a.id) AS system_managed,
         EXISTS (SELECT 1 FROM company_journal_lines l
           WHERE l.firm_id = a.firm_id AND l.company_id = a.company_id AND l.account_id = a.id) AS has_journal_references` : ''}
       FROM company_ledger_accounts a
       WHERE a.firm_id = $1 AND a.company_id = $2
       ORDER BY a.id ${lock ? 'FOR SHARE OF a' : ''}`,
      [actor.firmId, companyId],
    )
    return result.rows.map((row) => mapAccount(row, actor, companyId))
  }

  private async loadPeriod(client: pg.PoolClient, actor: AuthorizedActor, companyId: string, key: string, lock = false) {
    const result = await client.query<PeriodRow>(
      `SELECT period_key, period_start, period_end, status, version
       FROM company_accounting_periods
       WHERE firm_id = $1 AND company_id = $2 AND period_key = $3 ${lock ? 'FOR SHARE' : ''}`,
      [actor.firmId, companyId, key],
    )
    return result.rows[0] ? mapPeriod(result.rows[0], actor, companyId) : null
  }

  private async loadLines(client: pg.PoolClient, actor: AuthorizedActor, companyId: string, entryId: string) {
    const result = await client.query<JournalLineRow>(
      `SELECT line_id, entry_id, account_id, debit_cents, credit_cents, memo
       FROM company_journal_lines
       WHERE firm_id = $1 AND company_id = $2 AND entry_id = $3
       ORDER BY line_number`,
      [actor.firmId, companyId, entryId],
    )
    return result.rows.map((row) => mapLine(row, actor, companyId))
  }

  private async loadDraft(client: pg.PoolClient, actor: AuthorizedActor, companyId: string, entryId: string, lock = false) {
    const result = await client.query<JournalRow>(
      `SELECT id, period_key, entry_date, memo, status, version, created_at, updated_at${this.localAccountManagement ? ', reference' : ''}
       FROM company_journal_entries
       WHERE firm_id = $1 AND company_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : actor.role === 'client_viewer' ? '' : 'FOR SHARE'}`,
      [actor.firmId, companyId, entryId],
    )
    const row = result.rows[0]
    if (!row || row.status === 'deleted') throw new CompanyLedgerServiceError('NOT_FOUND', 'Journal entry unavailable.')
    return mapJournal(row, await this.loadLines(client, actor, companyId, entryId), actor, companyId)
  }

  async listAccounts(actor: CompanyLedgerActor, companyId: string): Promise<CompanyLedgerAccount[]> {
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, false)
      return this.loadAccounts(client, identity, companyId)
    })
  }

  private requireLocalAccounts() {
    if (!this.localAccountManagement) {
      throw new CompanyLedgerServiceError('UNAVAILABLE', 'Account management is available only in the local development workspace.')
    }
  }

  private validateAccount(input: AccountInput) {
    if (!plainObject(input) || Object.keys(input).some((key) => !['code', 'name', 'description', 'accountClass'].includes(key))
      || typeof input.code !== 'string' || typeof input.name !== 'string'
      || typeof input.description !== 'string' || typeof input.accountClass !== 'string') {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid account details.')
    }
    const problem = validateAccountInput(input)
    if (problem) throw new CompanyLedgerServiceError('INVALID', problem)
  }

  private async accountForUpdate(client: pg.PoolClient, actor: AuthorizedActor, companyId: string, accountId: string) {
    const locked = await client.query(
      'SELECT id FROM company_ledger_accounts WHERE firm_id=$1 AND company_id=$2 AND id=$3 FOR UPDATE',
      [actor.firmId, companyId, accountId],
    )
    if (!locked.rowCount) throw new CompanyLedgerServiceError('NOT_FOUND', 'Account unavailable.')
    const account = (await this.loadAccounts(client, actor, companyId)).find((item) => item.id === accountId)
    if (!account) throw new CompanyLedgerServiceError('NOT_FOUND', 'Account unavailable.')
    return account
  }

  async createAccount(actor: CompanyLedgerActor, companyId: string, input: AccountInput): Promise<CompanyLedgerAccount> {
    this.requireLocalAccounts()
    this.validateAccount(input)
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true)
      const id = randomUUID()
      await client.query(
        `INSERT INTO company_ledger_accounts
         (firm_id,company_id,id,code,name,description,account_class,created_by,updated_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
        [identity.firmId, companyId, id, input.code, input.name.trim(), input.description.trim(), input.accountClass, identity.userId],
      )
      const account = await this.accountForUpdate(client, identity, companyId, id)
      await this.audit(client, identity, companyId, 'account', id, 'account.create', null, 1, { current: account })
      return account
    })
  }

  async editAccount(actor: CompanyLedgerActor, companyId: string, accountId: string, expectedVersion: number, input: AccountInput): Promise<CompanyLedgerAccount> {
    this.requireLocalAccounts()
    assertUuid(accountId, 'account ID')
    if (!parseVersion(expectedVersion)) throw new CompanyLedgerServiceError('INVALID', 'Invalid account version.')
    this.validateAccount(input)
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true)
      const previous = await this.accountForUpdate(client, identity, companyId, accountId)
      if (previous.version !== expectedVersion) throw new CompanyLedgerServiceError('CONFLICT', 'Account changed; reload before saving.')
      if ((previous.systemManaged || previous.hasJournalReferences)
        && (previous.code !== input.code || previous.accountClass !== input.accountClass)) {
        throw new CompanyLedgerServiceError('CONFLICT', 'System or journal-referenced accounts cannot change number or type.')
      }
      await client.query(
        `UPDATE company_ledger_accounts SET code=$4,name=$5,description=$6,account_class=$7,
         updated_by=$8,version=version+1 WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [identity.firmId, companyId, accountId, input.code, input.name.trim(), input.description.trim(), input.accountClass, identity.userId],
      )
      const current = await this.accountForUpdate(client, identity, companyId, accountId)
      await this.audit(client, identity, companyId, 'account', accountId, 'account.update', previous.version, current.version, { previous, current })
      return current
    })
  }

  async archiveAccount(actor: CompanyLedgerActor, companyId: string, accountId: string, expectedVersion: number): Promise<CompanyLedgerAccount> {
    this.requireLocalAccounts()
    assertUuid(accountId, 'account ID')
    if (!parseVersion(expectedVersion)) throw new CompanyLedgerServiceError('INVALID', 'Invalid account version.')
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true)
      const previous = await this.accountForUpdate(client, identity, companyId, accountId)
      if (previous.version !== expectedVersion) throw new CompanyLedgerServiceError('CONFLICT', 'Account changed; reload before archiving.')
      if (previous.status !== 'active' || previous.systemManaged || previous.hasJournalReferences) {
        throw new CompanyLedgerServiceError('CONFLICT', 'Only active accounts without system or journal references can be archived.')
      }
      await client.query(
        `UPDATE company_ledger_accounts SET status='inactive',updated_by=$4,version=version+1
         WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [identity.firmId, companyId, accountId, identity.userId],
      )
      const current = await this.accountForUpdate(client, identity, companyId, accountId)
      await this.audit(client, identity, companyId, 'account', accountId, 'account.archive', previous.version, current.version, { previous, current })
      return current
    })
  }

  async readAccountAudit(actor: CompanyLedgerActor, companyId: string) {
    this.requireLocalAccounts()
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, false)
      const result = await client.query<{
        id: string; record_id: string; actor_id: string; action: string
        previous_version: number | null; resulting_version: number; details: Record<string, unknown>; created_at: Date
      }>(
        `SELECT id,record_id,actor_id,action,previous_version,resulting_version,details,created_at
         FROM company_ledger_audit WHERE firm_id=$1 AND company_id=$2 AND record_type='account'
         ORDER BY created_at DESC,id DESC LIMIT 100`,
        [identity.firmId, companyId],
      )
      return result.rows.map((row) => ({
        id: row.id, recordId: row.record_id, actorId: row.actor_id, action: row.action,
        previousVersion: row.previous_version, resultingVersion: row.resulting_version,
        details: row.details, createdAt: row.created_at.toISOString(),
      }))
    })
  }

  async readPeriods(actor: CompanyLedgerActor, companyId: string): Promise<Array<CompanyAccountingPeriod & {
    startDate: string
    endDate: string
  }>> {
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, false)
      const result = await client.query<PeriodRow>(
        `SELECT period_key, period_start, period_end, status, version
         FROM company_accounting_periods
         WHERE firm_id = $1 AND company_id = $2
         ORDER BY period_start`,
        [identity.firmId, companyId],
      )
      return result.rows.map((row) => mapPeriod(row, identity, companyId))
    })
  }

  async provisionPeriods(
    actor: CompanyLedgerActor,
    companyId: string,
    fromPeriod: string,
    throughPeriod: string,
  ): Promise<Array<CompanyAccountingPeriod & { startDate: string; endDate: string }>> {
    const keys = periodRange(fromPeriod, throughPeriod)
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true)
      const settingsInsert = await client.query(
        `INSERT INTO company_ledger_settings (firm_id, company_id, created_by, updated_by)
         VALUES ($1,$2,$3,$3) ON CONFLICT (firm_id, company_id) DO NOTHING
         RETURNING version`,
        [identity.firmId, companyId, identity.userId],
      )
      if (settingsInsert.rowCount) {
        await this.audit(client, identity, companyId, 'settings', companyId, 'settings.create', null, 1, {
          currency: 'USD',
          accountingBasis: 'accrual',
          fiscalYearStartMonth: 1,
        })
      }
      await client.query(
        'SELECT version FROM company_ledger_settings WHERE firm_id = $1 AND company_id = $2 FOR UPDATE',
        [identity.firmId, companyId],
      )

      const provisioned: Array<CompanyAccountingPeriod & { startDate: string; endDate: string }> = []
      for (const key of keys) {
        const parts = periodParts(key)
        const inserted = await client.query(
          `INSERT INTO company_accounting_periods
           (firm_id, company_id, period_key, period_start, period_end, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (firm_id, company_id, period_key) DO NOTHING
           RETURNING version`,
          [identity.firmId, companyId, key, parts.start, parts.end, identity.userId],
        )
        if (inserted.rowCount) {
          await this.audit(client, identity, companyId, 'period', key, 'period.create', null, 1, {
            periodStart: parts.start,
            periodEnd: parts.end,
          })
        }
        const current = await this.loadPeriod(client, identity, companyId, key, true)
        if (!current) throw new CompanyLedgerServiceError('CONFLICT', 'Accounting period provisioning did not persist.')
        provisioned.push(current)
      }
      return provisioned
    })
  }

  async setFiscalYearStartMonth(
    actor: CompanyLedgerActor,
    companyId: string,
    month: number,
    expectedVersion: number,
  ): Promise<{ month: number; version: number }> {
    if (!Number.isInteger(month) || month < 1 || month > 12 || !parseVersion(expectedVersion)) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid fiscal calendar update.')
    }
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true, true)
      const current = await client.query<{ version: number; fiscal_year_start_month: number }>(
        `SELECT version, fiscal_year_start_month FROM company_ledger_settings
         WHERE firm_id = $1 AND company_id = $2 FOR UPDATE`,
        [identity.firmId, companyId],
      )
      const row = current.rows[0]
      if (!row) throw new CompanyLedgerServiceError('NOT_FOUND', 'Company ledger settings are not initialized.')
      if (row.version !== expectedVersion) throw new CompanyLedgerServiceError('CONFLICT', 'Ledger settings changed; reload and retry.')
      const updated = await client.query<{ version: number }>(
        `UPDATE company_ledger_settings
         SET fiscal_year_start_month = $3, updated_by = $4, version = version + 1
         WHERE firm_id = $1 AND company_id = $2 AND version = $5
         RETURNING version`,
        [identity.firmId, companyId, month, identity.userId, expectedVersion],
      )
      if (!updated.rowCount) throw new CompanyLedgerServiceError('CONFLICT', 'Ledger settings changed; reload and retry.')
      const version = updated.rows[0].version
      await this.audit(client, identity, companyId, 'settings', companyId, 'settings.update', expectedVersion, version, {
        previousFiscalYearStartMonth: row.fiscal_year_start_month,
        fiscalYearStartMonth: month,
      })
      return { month, version }
    })
  }

  private async validateDraft(
    client: pg.PoolClient,
    actor: AuthorizedActor,
    companyId: string,
    input: { id: string; date: string; memo: string; lines: JournalLineInput[]; createdAt: string; updatedAt: string },
    lockRows: boolean,
  ): Promise<CompanyJournalDraftResult> {
    if (typeof input.memo !== 'string' || !input.memo.trim() || input.memo.length > 2000) {
      throw new CompanyLedgerServiceError('INVALID', 'A journal memo is required and must be at most 2,000 characters.')
    }
    if (!isValidIsoDate(input.date)) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal date.')
    }
    validateLines(input.lines)
    const periodKey = input.date.slice(0, 7)
    const period = await this.loadPeriod(client, actor, companyId, periodKey, lockRows)
    if (!period || period.status !== 'open') {
      return { ok: false, code: 'CONFLICT', message: 'An open accounting period is required for this journal.' }
    }
    const accounts = await this.loadAccounts(client, actor, companyId, lockRows)
    const entry: CompanyJournalEntry = {
      firmId: actor.firmId,
      companyId,
      id: input.id,
      periodKey,
      date: input.date,
      memo: input.memo.trim(),
      status: 'draft',
      version: 1,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
      lines: input.lines.map((line) => ({
        firmId: actor.firmId,
        companyId,
        id: randomUUID(),
        entryId: input.id,
        accountId: line.accountId,
        debitCents: line.debitCents,
        creditCents: line.creditCents,
        memo: line.memo?.trim() ?? '',
      })),
    }
    const snapshot: CompanyLedgerSnapshot = {
      firmId: actor.firmId,
      companyId,
      accounts,
      periods: [period],
      entries: [],
      transactionReferences: [],
    }
    return validateCompanyJournalDraft(entry, snapshot)
  }

  async createJournalDraft(
    actor: CompanyLedgerActor,
    companyId: string,
    input: CreateJournalDraftInput,
  ): Promise<CompanyJournalEntry> {
    assertUuid(companyId, 'company ID')
    if (!plainObject(input) || !parseVersion(input.expectedPeriodVersion)
      || typeof input.date !== 'string' || typeof input.memo !== 'string') {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal draft request.')
    }
    if (!isValidIsoDate(input.date)) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal date.')
    }
    if (input.reference !== undefined && (!this.localAccountManagement
      || (input.reference !== null && (typeof input.reference !== 'string' || !validJournalReference(input.reference))))) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal reference.')
    }
    const id = randomUUID()
    const now = this.now().toISOString()
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true)
      const period = await this.loadPeriod(client, identity, companyId, input.date.slice(0, 7), true)
      if (!period || period.status !== 'open' || period.version !== input.expectedPeriodVersion) {
        throw new CompanyLedgerServiceError('CONFLICT', 'The accounting period is missing, closed, or has changed.')
      }
      const validation = await this.validateDraft(client, identity, companyId, {
        id,
        date: input.date,
        memo: input.memo,
        lines: input.lines,
        createdAt: now,
        updatedAt: now,
      }, true)
      if (!validation.ok) {
        throw new CompanyLedgerServiceError(validation.code, validation.message)
      }
      await client.query(
        `INSERT INTO company_journal_entries
         (firm_id, company_id, id, period_key, entry_date, memo, entry_kind, created_by, updated_by${this.localAccountManagement ? ', reference' : ''})
         VALUES ($1,$2,$3,$4,$5,$6,'manual',$7,$7${this.localAccountManagement ? ',$8' : ''})`,
        [identity.firmId, companyId, id, input.date.slice(0, 7), input.date, input.memo.trim(), identity.userId,
          ...(this.localAccountManagement ? [input.reference || null] : [])],
      )
      const entry = await this.replaceLines(client, identity, companyId, id, input.lines)
      await this.audit(client, identity, companyId, 'journal-entry', id, 'journal.draft', null, 1, {
        date: input.date,
        ...(this.localAccountManagement ? { reference: input.reference || null } : {}),
        memo: input.memo.trim(),
        lines: entry,
      })
      return this.loadDraft(client, identity, companyId, id)
    })
  }

  private async replaceLines(
    client: pg.PoolClient,
    actor: AuthorizedActor,
    companyId: string,
    entryId: string,
    input: JournalLineInput[],
  ) {
    const entries = input.map((line) => ({
      id: randomUUID(),
      accountId: line.accountId,
      debitCents: line.debitCents,
      creditCents: line.creditCents,
      memo: line.memo?.trim() ?? '',
    }))
    for (let index = 0; index < entries.length; index += 1) {
      const line = entries[index]
      await client.query(
        `INSERT INTO company_journal_lines
         (firm_id, company_id, entry_id, line_id, line_number, account_id, debit_cents, credit_cents, memo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [actor.firmId, companyId, entryId, line.id, index + 1, line.accountId, line.debitCents, line.creditCents, line.memo],
      )
    }
    return entries
  }

  async editJournalDraft(
    actor: CompanyLedgerActor,
    companyId: string,
    entryId: string,
    input: EditJournalDraftInput,
  ): Promise<CompanyJournalEntry> {
    assertUuid(companyId, 'company ID')
    assertUuid(entryId, 'journal ID')
    if (!plainObject(input) || !parseVersion(input.expectedVersion) || typeof input.memo !== 'string') {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal draft update.')
    }
    if ((input.date !== undefined || input.expectedPeriodVersion !== undefined || input.reference !== undefined) && !this.localAccountManagement) {
      throw new CompanyLedgerServiceError('INVALID', 'Journal date and reference editing is available only locally.')
    }
    if ((input.date !== undefined && (!isValidIsoDate(input.date) || !parseVersion(input.expectedPeriodVersion)))
      || (input.date === undefined && input.expectedPeriodVersion !== undefined)
      || (input.reference !== undefined && input.reference !== null
        && (typeof input.reference !== 'string' || !validJournalReference(input.reference)))) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal date, period version, or reference.')
    }
    const now = this.now().toISOString()
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true)
      const current = await this.loadDraft(client, identity, companyId, entryId, true)
      if (current.status !== 'draft') throw new CompanyLedgerServiceError('CONFLICT', 'Only a draft journal can be edited.')
      if (current.version !== input.expectedVersion) throw new CompanyLedgerServiceError('CONFLICT', 'Journal changed; reload and retry.')
      const date = input.date ?? current.date
      const originalPeriod = await this.loadPeriod(client, identity, companyId, current.periodKey, true)
      const targetPeriod = date.slice(0, 7) === current.periodKey
        ? originalPeriod : await this.loadPeriod(client, identity, companyId, date.slice(0, 7), true)
      if (!originalPeriod || originalPeriod.status !== 'open' || !targetPeriod || targetPeriod.status !== 'open'
        || (input.date !== undefined && targetPeriod.version !== input.expectedPeriodVersion)
        || date < targetPeriod.startDate || date > targetPeriod.endDate) {
        throw new CompanyLedgerServiceError('CONFLICT', 'The accounting period is missing, closed, or has changed.')
      }
      const reference = input.reference === undefined ? current.reference ?? null : input.reference || null
      const validation = await this.validateDraft(client, identity, companyId, {
        id: entryId,
        date,
        memo: input.memo,
        lines: input.lines,
        createdAt: current.createdAt,
        updatedAt: now,
      }, true)
      if (!validation.ok) throw new CompanyLedgerServiceError(validation.code, validation.message)

      const updated = await client.query(
        `UPDATE company_journal_entries
         SET memo = $4, updated_by = $5, version = version + 1${this.localAccountManagement ? ', entry_date = $7, period_key = $8, reference = $9' : ''}
         WHERE firm_id = $1 AND company_id = $2 AND id = $3 AND version = $6 AND status = 'draft'`,
        [identity.firmId, companyId, entryId, input.memo.trim(), identity.userId, input.expectedVersion,
          ...(this.localAccountManagement ? [date, date.slice(0, 7), reference] : [])],
      )
      if (!updated.rowCount) throw new CompanyLedgerServiceError('CONFLICT', 'Journal changed; reload and retry.')
      await client.query(
        'DELETE FROM company_journal_lines WHERE firm_id = $1 AND company_id = $2 AND entry_id = $3',
        [identity.firmId, companyId, entryId],
      )
      const lines = await this.replaceLines(client, identity, companyId, entryId, input.lines)
      await this.audit(client, identity, companyId, 'journal-entry', entryId, 'journal.update', current.version, current.version + 1, {
        previous: { date: current.date, reference: current.reference ?? null, memo: current.memo, lines: current.lines },
        current: { date, reference, memo: input.memo.trim(), lines },
      })
      return this.loadDraft(client, identity, companyId, entryId)
    })
  }

  async validateJournalDraft(
    actor: CompanyLedgerActor,
    companyId: string,
    entryId: string,
    recordValidation = false,
  ): Promise<CompanyLedgerDraftValidation> {
    assertUuid(companyId, 'company ID')
    assertUuid(entryId, 'journal ID')
    if (recordValidation && !this.localAccountManagement) {
      throw new CompanyLedgerServiceError('FORBIDDEN', 'Validation audit is available only locally.')
    }
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, false)
      const entry = await this.loadDraft(client, identity, companyId, entryId)
      if (entry.status !== 'draft') {
        return { ok: false, code: 'CONFLICT', message: 'Only a draft journal can be validated.', version: entry.version }
      }
      const result = await this.validateDraft(client, identity, companyId, {
        id: entry.id,
        date: entry.date,
        memo: entry.memo,
        lines: entry.lines.map((line) => ({
          accountId: line.accountId,
          debitCents: line.debitCents,
          creditCents: line.creditCents,
          memo: line.memo,
        })),
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }, false)
      if (recordValidation) {
        await client.query(
          `INSERT INTO ledgerops_local_journal_validations
           (id, firm_id, company_id, entry_id, actor_id, entry_version, valid, details)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
          [randomUUID(), identity.firmId, companyId, entry.id, identity.userId, entry.version, result.ok,
            JSON.stringify({ memo: entry.memo, reference: entry.reference ?? null, date: entry.date,
              ...(identity.name ? { actorIdentity: { source: 'oidc-session', name: identity.name } } : {}),
              ...(result.ok ? {} : { reason: result.message }) })],
        )
      }
      return { ...result, version: entry.version }
    })
  }

  async softDeleteJournalDraft(
    actor: CompanyLedgerActor,
    companyId: string,
    entryId: string,
    expectedVersion: number,
    reason: string,
  ): Promise<{ id: string; status: 'deleted'; version: number }> {
    assertUuid(companyId, 'company ID')
    assertUuid(entryId, 'journal ID')
    if (!parseVersion(expectedVersion) || typeof reason !== 'string' || !reason.trim() || reason.length > 2000) {
      throw new CompanyLedgerServiceError('INVALID', 'A valid expected version and deletion reason are required.')
    }
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, true)
      const current = await this.loadDraft(client, identity, companyId, entryId, true)
      if (current.status !== 'draft' || current.version !== expectedVersion) {
        throw new CompanyLedgerServiceError('CONFLICT', 'Only the current draft version can be deleted.')
      }
      const result = await client.query(
        `UPDATE company_journal_entries
         SET status = 'deleted', deleted_by = $4, deleted_reason = $5,
             updated_by = $4, version = version + 1
         WHERE firm_id = $1 AND company_id = $2 AND id = $3
           AND status = 'draft' AND version = $6`,
        [identity.firmId, companyId, entryId, identity.userId, reason.trim(), expectedVersion],
      )
      if (!result.rowCount) throw new CompanyLedgerServiceError('CONFLICT', 'Journal changed; reload and retry.')
      await this.audit(client, identity, companyId, 'journal-entry', entryId, 'journal.delete', expectedVersion, expectedVersion + 1, {
        reason: reason.trim(),
        memo: current.memo,
        ...(this.localAccountManagement ? { date: current.date, reference: current.reference ?? null } : {}),
        lines: current.lines,
      })
      return { id: entryId, status: 'deleted', version: expectedVersion + 1 }
    })
  }

  async readJournalHistory(
    actor: CompanyLedgerActor,
    companyId: string,
    options: { limit?: number; before?: JournalHistoryCursor; search?: string } = {},
  ): Promise<{ entries: CompanyJournalEntry[]; nextCursor: JournalHistoryCursor | null }> {
    assertUuid(companyId, 'company ID')
    if (!plainObject(options)) throw new CompanyLedgerServiceError('INVALID', 'Invalid journal history options.')
    const limit = options.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new CompanyLedgerServiceError('INVALID', 'Journal history limit must be between 1 and 100.')
    }
    if (options.before !== undefined && (!plainObject(options.before)
      || typeof options.before.date !== 'string'
      || !isValidIsoDate(options.before.date)
      || typeof options.before.id !== 'string'
      || !uuid.test(options.before.id))) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal history cursor.')
    }
    if (options.search !== undefined && (typeof options.search !== 'string' || options.search.length > 200 || options.search.includes('\0'))) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal history search.')
    }
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, false)
      const cursor = options.before
      const result = await client.query<JournalRow>(
        `SELECT id, period_key, entry_date, memo, status, version, created_at, updated_at${this.localAccountManagement ? ', reference' : ''}
         FROM company_journal_entries
         WHERE firm_id = $1 AND company_id = $2 AND status IN ('draft','posted')
           AND ($3::date IS NULL OR (entry_date, id) < ($3::date, $4::uuid))
           AND ($6::text = '' OR strpos(lower(memo), lower($6)) > 0 OR strpos(entry_date::text, $6) > 0${this.localAccountManagement ? " OR strpos(lower(coalesce(reference, '')), lower($6)) > 0" : ''})
         ORDER BY entry_date DESC, id DESC
         LIMIT $5`,
        [identity.firmId, companyId, cursor?.date ?? null, cursor?.id ?? null, limit + 1, options.search?.trim() ?? ''],
      )
      const hasMore = result.rows.length > limit
      const rows = result.rows.slice(0, limit)
      const ids = rows.map((row) => row.id)
      const lineRows = ids.length
        ? await client.query<JournalLineRow>(
          `SELECT line_id, entry_id, account_id, debit_cents, credit_cents, memo
           FROM company_journal_lines
           WHERE firm_id = $1 AND company_id = $2 AND entry_id = ANY($3::uuid[])
           ORDER BY entry_id, line_number`,
          [identity.firmId, companyId, ids],
        )
        : { rows: [] as JournalLineRow[] }
      const linesByEntry = new Map<string, CompanyJournalLine[]>()
      for (const row of lineRows.rows) {
        const lines = linesByEntry.get(row.entry_id) ?? []
        lines.push(mapLine(row, identity, companyId))
        linesByEntry.set(row.entry_id, lines)
      }
      const entries = rows.map((row) => mapJournal(row, linesByEntry.get(row.id) ?? [], identity, companyId))
      const last = entries.at(-1)
      return {
        entries,
        nextCursor: hasMore && last ? { date: last.date, id: last.id } : null,
      }
    })
  }

  async readJournalAudit(
    actor: CompanyLedgerActor,
    companyId: string,
    options: { limit?: number; before?: JournalAuditCursor; search?: string } = {},
  ): Promise<{ events: CompanyLedgerAuditEvent[]; nextCursor: JournalAuditCursor | null }> {
    assertUuid(companyId, 'company ID')
    if (!plainObject(options)) throw new CompanyLedgerServiceError('INVALID', 'Invalid journal audit options.')
    const limit = options.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new CompanyLedgerServiceError('INVALID', 'Journal audit limit must be between 1 and 100.')
    }
    if (options.before !== undefined && !validJournalAuditCursor(options.before)) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal audit cursor.')
    }
    if (options.search !== undefined && (typeof options.search !== 'string' || options.search.length > 200 || options.search.includes('\0'))) {
      throw new CompanyLedgerServiceError('INVALID', 'Invalid journal audit search.')
    }
    return this.transaction(async (client) => {
      const identity = await this.authorize(client, actor, companyId, false)
      const searchFields = `details->>'memo', details->>'reference', details->>'date', details->>'reason',
        details #>> '{previous,memo}', details #>> '{previous,reference}', details #>> '{previous,date}',
        details #>> '{current,memo}', details #>> '{current,reference}', details #>> '{current,date}',
        details::text, actor_id::text, created_at::text,
        CASE WHEN details #>> '{actorIdentity,source}' = 'oidc-session'
          THEN details #>> '{actorIdentity,name}' END,
        CASE WHEN $8::boolean AND actor_id = $9::uuid THEN $10::text END`
      const result = await client.query<{
        id: string
        record_id: string
        actor_id: string
        action: string
        memo: string | null
        date: string | null
        previous_date: string | null
        reference: string | null
        previous_reference: string | null
        reason: string | null
        previous_version: number | null
        resulting_version: number
        created_at: Date
        cursor_timestamp: string
        source: 'journal' | 'validation'
        details: Record<string, unknown>
      }>(
        `WITH events AS (
           (SELECT id, record_id, actor_id, action, previous_version, resulting_version, details, created_at, 'journal'::text AS source
            FROM company_ledger_audit
            WHERE firm_id = $1 AND company_id = $2 AND record_type = 'journal-entry'
              AND ($3::timestamptz IS NULL OR (created_at, id, 'journal'::text) < ($3::timestamptz, $4::uuid, $5::text))
              AND ($6::text = '' OR strpos(lower(concat_ws(' ', ${searchFields}, action,
                CASE action WHEN 'journal.draft' THEN 'draft created' WHEN 'journal.update' THEN 'draft edited'
                  WHEN 'journal.delete' THEN 'draft deleted' ELSE action END, record_id)), lower($6)) > 0)
            ORDER BY created_at DESC, id DESC LIMIT $7)
           ${this.localAccountManagement ? `UNION ALL
           (SELECT id, entry_id::text AS record_id, actor_id,
              CASE WHEN valid THEN 'journal.validation' ELSE 'journal.validation_failed' END AS action,
              NULL::integer AS previous_version, entry_version AS resulting_version, details, created_at, 'validation'::text AS source
            FROM ledgerops_local_journal_validations
            WHERE firm_id = $1 AND company_id = $2
              AND ($3::timestamptz IS NULL OR (created_at, id, 'validation'::text) < ($3::timestamptz, $4::uuid, $5::text))
              AND ($6::text = '' OR strpos(lower(concat_ws(' ', ${searchFields},
                CASE WHEN valid THEN 'journal.validation draft validated' ELSE 'journal.validation_failed validation failed' END,
                entry_id::text)), lower($6)) > 0)
            ORDER BY created_at DESC, id DESC LIMIT $7)` : ''}
         )
         SELECT id, record_id, actor_id, action, COALESCE(details->>'memo', details #>> '{current,memo}') AS memo,
                COALESCE(details->>'date', details #>> '{current,date}') AS date,
                details #>> '{previous,date}' AS previous_date,
                COALESCE(details->>'reference', details #>> '{current,reference}') AS reference,
                details #>> '{previous,reference}' AS previous_reference,
                details->>'reason' AS reason, previous_version, resulting_version, created_at, details, source,
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_timestamp
         FROM events ORDER BY created_at DESC, id DESC, source DESC LIMIT $7`,
        [identity.firmId, companyId, options.before?.timestamp ?? null, options.before?.id ?? null,
          options.before?.source ?? null, options.search?.trim() ?? '', limit + 1,
          this.localAccountManagement, identity.userId, identity.name],
      )
      const rows = result.rows.slice(0, limit)
      const events = rows.map((row) => ({
        id: row.id,
        recordId: row.record_id,
        actorId: row.actor_id,
        actorName: this.localAccountManagement
          ? (plainObject(row.details.actorIdentity) && row.details.actorIdentity.source === 'oidc-session'
            ? verifiedDisplayName(row.details.actorIdentity.name) : null)
            ?? (row.actor_id === identity.userId ? identity.name : null)
          : null,
        action: row.action,
        memo: row.memo,
        date: row.date,
        previousDate: row.previous_date,
        reference: row.reference,
        previousReference: row.previous_reference,
        reason: row.reason,
        previousVersion: row.previous_version,
        resultingVersion: row.resulting_version,
        createdAt: row.created_at.toISOString(),
        source: row.source,
        details: row.details,
      }))
      const last = rows.at(-1)
      return { events, nextCursor: result.rows.length > limit && last
        ? { timestamp: last.cursor_timestamp, id: last.id, source: last.source } : null }
    })
  }
}

export type CompanyLedgerDraftValidation = CompanyJournalDraftResult & { version: number }
