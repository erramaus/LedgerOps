import { apiFetch } from './apiClient'
import { WorkspaceError, type AccountingWorkspaceProvider, type HistoryCursor, type HistoryPage, type WorkspaceData, type WorkspaceErrorCode, type WorkspacePeriod } from './accountingWorkspaceProvider'
import type { CompanyJournalEntry, CompanyLedgerAccount } from '../../shared/companyLedger'
import { validJournalAuditCursor } from '../../shared/journalAudit'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const string = (value: unknown): value is string => typeof value === 'string'
const version = (value: unknown): value is number => Number.isSafeInteger(value) && typeof value === 'number' && value > 0
const scope = (value: Record<string, unknown>, companyId: string) => value.companyId === companyId && string(value.firmId) && uuid.test(value.firmId)
const account = (value: unknown, companyId: string): value is CompanyLedgerAccount => object(value) && scope(value, companyId)
  && string(value.id) && uuid.test(value.id) && string(value.code) && string(value.name)
  && ['asset', 'liability', 'equity', 'income', 'cogs', 'expense', 'other_income', 'other_expense'].includes(String(value.accountClass))
  && ['active', 'inactive'].includes(String(value.status)) && version(value.version)
  && (value.description === undefined || string(value.description))
  && (value.systemManaged === undefined || typeof value.systemManaged === 'boolean')
  && (value.hasJournalReferences === undefined || typeof value.hasJournalReferences === 'boolean')
const managedAccount = (value: unknown, companyId: string): value is CompanyLedgerAccount => account(value, companyId)
  && typeof value.description === 'string' && typeof value.systemManaged === 'boolean' && typeof value.hasJournalReferences === 'boolean'
const period = (value: unknown, companyId: string): value is WorkspacePeriod => object(value) && scope(value, companyId)
  && string(value.key) && /^\d{4}-(0[1-9]|1[0-2])$/.test(value.key) && string(value.startDate) && string(value.endDate)
  && ['open', 'closed', 'locked'].includes(String(value.status)) && version(value.version)
const entry = (value: unknown, companyId: string): value is CompanyJournalEntry => object(value) && scope(value, companyId)
  && string(value.id) && uuid.test(value.id) && string(value.periodKey) && string(value.date) && string(value.memo)
  && (value.reference === undefined || value.reference === null || string(value.reference))
  && ['draft', 'posted'].includes(String(value.status)) && version(value.version) && string(value.createdAt) && string(value.updatedAt)
  && Array.isArray(value.lines) && value.lines.every((line: unknown) => object(line) && scope(line, companyId) && line.entryId === value.id
    && string(line.id) && uuid.test(line.id) && string(line.accountId) && uuid.test(line.accountId) && string(line.memo)
    && typeof line.debitCents === 'number' && Number.isSafeInteger(line.debitCents) && line.debitCents >= 0
    && typeof line.creditCents === 'number' && Number.isSafeInteger(line.creditCents) && line.creditCents >= 0)
const cursor = (value: unknown): value is HistoryCursor => object(value) && string(value.date) && string(value.id) && uuid.test(value.id)
const malformed = () => new WorkspaceError('UNAVAILABLE', 'The accounting server returned an invalid response.')

export function createAccountingWorkspaceApiProvider(): AccountingWorkspaceProvider {
  const path = (companyId: string) => {
    if (!uuid.test(companyId)) throw new WorkspaceError('INVALID', 'Select a valid authorized company.')
    return `/api/ledger/${companyId}`
  }
  async function request(url: string, init?: RequestInit): Promise<unknown> {
    let response: Response
    try { response = await apiFetch(url, init) }
    catch { throw new WorkspaceError('UNAVAILABLE', 'The accounting service is unavailable. Try again when the database is available.') }
    let body: unknown
    try { body = await response.json() } catch { throw malformed() }
    if (!response.ok) {
      const code: WorkspaceErrorCode = response.status === 401 ? 'UNAUTHORIZED'
        : response.status === 403 ? 'FORBIDDEN' : response.status === 404 ? 'NOT_FOUND'
          : response.status === 409 ? 'CONFLICT' : response.status === 400 ? 'INVALID' : 'UNAVAILABLE'
      const detail = object(body) && string(body.error) ? body.error : ''
      const prefix = code === 'UNAUTHORIZED' ? 'Your session is missing or expired. Sign in again.'
        : code === 'FORBIDDEN' ? 'Access denied. Company permission may have been revoked or the request could not be authorized.'
          : code === 'CONFLICT' ? 'The request conflicts with the current ledger state.'
            : code === 'INVALID' ? 'The request is invalid.'
              : code === 'NOT_FOUND' ? 'The requested record was not found.' : 'The accounting service or database is unavailable.'
      throw new WorkspaceError(code, detail ? `${prefix} ${detail}` : prefix)
    }
    return body
  }
  const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  async function history(companyId: string, before?: HistoryCursor, search?: string): Promise<HistoryPage> {
    const query = new URLSearchParams({ limit: '50' })
    if (before) { query.set('beforeDate', before.date); query.set('beforeId', before.id) }
    if (search?.trim()) query.set('search', search.trim())
    const result = await request(`${path(companyId)}/journal-history?${query}`)
    if (!object(result) || !object(result.history) || !Array.isArray(result.history.entries)
      || !result.history.entries.every((item: unknown) => entry(item, companyId))
      || !(result.history.nextCursor === null || cursor(result.history.nextCursor))) throw malformed()
    return { entries: result.history.entries, nextCursor: result.history.nextCursor }
  }
  return {
    async load(companyId): Promise<WorkspaceData> {
      const base = path(companyId)
      const [accounts, periods, page] = await Promise.all([request(`${base}/accounts`), request(`${base}/periods`), history(companyId)])
      if (!object(accounts) || !Array.isArray(accounts.accounts) || !accounts.accounts.every((item: unknown) => account(item, companyId))
        || !object(periods) || !Array.isArray(periods.periods) || !periods.periods.every((item: unknown) => period(item, companyId))) throw malformed()
      return { accounts: accounts.accounts, periods: periods.periods, entries: page.entries, nextCursor: page.nextCursor }
    },
    history,
    async createAccount(companyId, input) {
      const result = await request(`${path(companyId)}/accounts`, json('POST', input))
      if (!object(result) || !managedAccount(result.account, companyId)) throw malformed()
      return result.account
    },
    async editAccount(companyId, accountId, expectedVersion, input) {
      if (!uuid.test(accountId)) throw new WorkspaceError('INVALID', 'Invalid account ID.')
      const result = await request(`${path(companyId)}/accounts/${accountId}`, json('PATCH', { ...input, expectedVersion }))
      if (!object(result) || !managedAccount(result.account, companyId) || result.account.id !== accountId) throw malformed()
      return result.account
    },
    async archiveAccount(companyId, accountId, expectedVersion) {
      if (!uuid.test(accountId)) throw new WorkspaceError('INVALID', 'Invalid account ID.')
      const result = await request(`${path(companyId)}/accounts/${accountId}/archive`, json('POST', { expectedVersion }))
      if (!object(result) || !managedAccount(result.account, companyId) || result.account.id !== accountId || result.account.status !== 'inactive') throw malformed()
      return result.account
    },
    async accountAudit(companyId) {
      const result = await request(`${path(companyId)}/account-audit`)
      if (!object(result) || !Array.isArray(result.events) || !result.events.every((item: unknown) =>
        object(item) && string(item.id) && uuid.test(item.id) && string(item.recordId) && uuid.test(item.recordId)
        && string(item.actorId) && uuid.test(item.actorId) && string(item.action) && object(item.details)
        && (item.previousVersion === null || version(item.previousVersion))
        && version(item.resultingVersion) && string(item.createdAt))) throw malformed()
      return result.events
    },
    async audit(companyId, before, search) {
      const query = new URLSearchParams({ limit: '50' })
      if (before) {
        query.set('beforeTimestamp', before.timestamp)
        query.set('beforeId', before.id)
        query.set('beforeSource', before.source)
      }
      if (search?.trim()) query.set('search', search.trim())
      const result = await request(`${path(companyId)}/journal-audit?${query}`)
      if (!object(result) || !Array.isArray(result.events) || !result.events.every((item: unknown) =>
        object(item) && string(item.id) && uuid.test(item.id) && string(item.recordId) && uuid.test(item.recordId)
        && string(item.actorId) && uuid.test(item.actorId) && string(item.action)
        && (item.actorName === undefined || item.actorName === null || (string(item.actorName) && item.actorName.trim().length > 0 && item.actorName.length <= 200))
        && (item.source === 'journal' || item.source === 'validation')
        && object(item.details)
        && (item.memo === null || string(item.memo)) && (item.reason === null || string(item.reason))
        && (item.date === undefined || item.date === null || string(item.date))
        && (item.previousDate === undefined || item.previousDate === null || string(item.previousDate))
        && (item.reference === undefined || item.reference === null || string(item.reference))
        && (item.previousReference === undefined || item.previousReference === null || string(item.previousReference))
        && (item.previousVersion === null || version(item.previousVersion))
        && version(item.resultingVersion) && string(item.createdAt))
        || !(result.nextCursor === null || validJournalAuditCursor(result.nextCursor))) throw malformed()
      return { events: result.events, nextCursor: result.nextCursor }
    },
    async create(companyId, input) {
      const result = await request(`${path(companyId)}/journal-drafts`, json('POST', input))
      if (!object(result) || !entry(result.entry, companyId)) throw malformed()
      return result.entry
    },
    async edit(companyId, entryId, input) {
      if (!uuid.test(entryId)) throw new WorkspaceError('INVALID', 'Invalid journal ID.')
      const result = await request(`${path(companyId)}/journal-drafts/${entryId}`, json('PATCH', input))
      if (!object(result) || !entry(result.entry, companyId) || result.entry.id !== entryId) throw malformed()
      return result.entry
    },
    async validate(companyId, entryId) {
      if (!uuid.test(entryId)) throw new WorkspaceError('INVALID', 'Invalid journal ID.')
      const result = await request(`${path(companyId)}/journal-drafts/${entryId}/validation`, json('POST', {}))
      if (!object(result) || result.valid !== true || !version(result.version)) throw malformed()
      return { valid: true, version: result.version }
    },
    async remove(companyId, entryId, expectedVersion, reason) {
      if (!uuid.test(entryId)) throw new WorkspaceError('INVALID', 'Invalid journal ID.')
      const result = await request(`${path(companyId)}/journal-drafts/${entryId}`, json('DELETE', { expectedVersion, reason }))
      if (!object(result) || !object(result.entry) || result.entry.id !== entryId || result.entry.status !== 'deleted' || !version(result.entry.version)) throw malformed()
    },
  }
}
