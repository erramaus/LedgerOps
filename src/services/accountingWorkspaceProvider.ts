import { validJournalReference, validateCompanyJournalDraft, type CompanyAccountingPeriod, type CompanyJournalEntry, type CompanyJournalLine, type CompanyLedgerAccount } from '../../shared/companyLedger'
import { validateAccountInput, type AccountInput } from '../../shared/companyAccounts'
import type { JournalAuditCursor } from '../../shared/journalAudit'

export type DraftLine = { accountId: string; debitCents: number; creditCents: number; memo?: string }
export type CreateDraft = { date: string; reference?: string | null; memo: string; expectedPeriodVersion: number; lines: DraftLine[] }
export type EditDraft = { expectedVersion: number; date?: string; expectedPeriodVersion?: number; reference?: string | null; memo: string; lines: DraftLine[] }
export type WorkspacePeriod = CompanyAccountingPeriod & { startDate: string; endDate: string }
export type HistoryCursor = { date: string; id: string }
export type HistoryPage = { entries: CompanyJournalEntry[]; nextCursor: HistoryCursor | null }
export type JournalAuditEvent = { id: string; recordId: string; actorId: string; actorName?: string | null; action: string; memo: string | null; reason: string | null; previousDate?: string | null; date?: string | null; previousReference?: string | null; reference?: string | null; previousVersion: number | null; resultingVersion: number; createdAt: string; source: 'journal' | 'validation'; details: Record<string, unknown> }
export type JournalAuditPage = { events: JournalAuditEvent[]; nextCursor: JournalAuditCursor | null }
export type AccountAuditEvent = { id: string; recordId: string; actorId: string; action: string; previousVersion: number | null; resultingVersion: number; details: Record<string, unknown>; createdAt: string }
export type WorkspaceData = { accounts: CompanyLedgerAccount[]; periods: WorkspacePeriod[]; entries: CompanyJournalEntry[]; nextCursor: HistoryCursor | null }
export type WorkspaceErrorCode = 'UNAUTHORIZED' | 'INVALID' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'UNAVAILABLE'
export class WorkspaceError extends Error {
  constructor(readonly code: WorkspaceErrorCode, message: string) { super(message) }
}

export interface AccountingWorkspaceProvider {
  load(companyId: string): Promise<WorkspaceData>
  create(companyId: string, input: CreateDraft): Promise<CompanyJournalEntry>
  edit(companyId: string, entryId: string, input: EditDraft): Promise<CompanyJournalEntry>
  remove(companyId: string, entryId: string, expectedVersion: number, reason: string): Promise<void>
  validate(companyId: string, entryId: string): Promise<{ valid: true; version: number }>
  history(companyId: string, before?: HistoryCursor, search?: string): Promise<HistoryPage>
  audit?(companyId: string, before?: JournalAuditCursor, search?: string): Promise<JournalAuditPage>
  createAccount?(companyId: string, input: AccountInput): Promise<CompanyLedgerAccount>
  editAccount?(companyId: string, accountId: string, expectedVersion: number, input: AccountInput): Promise<CompanyLedgerAccount>
  archiveAccount?(companyId: string, accountId: string, expectedVersion: number): Promise<CompanyLedgerAccount>
  accountAudit?(companyId: string): Promise<AccountAuditEvent[]>
}

const companyIds = ['abc-plumbing', 'green-leaf-landscaping', 'smith-construction', 'johnson-dental', 'acme-consulting']
const firmId = 'fictional-development-firm'
const clone = <T>(value: T): T => structuredClone(value)

function createCompany(companyId: string): WorkspaceData {
  const scope = { firmId, companyId }
  const accounts: CompanyLedgerAccount[] = [
    { ...scope, id: `${companyId}-cash`, code: '1000', name: 'Cash', accountClass: 'asset', status: 'active', version: 1 },
    { ...scope, id: `${companyId}-revenue`, code: '4000', name: 'Service revenue', accountClass: 'income', status: 'active', version: 1 },
    { ...scope, id: `${companyId}-expense`, code: '6000', name: 'Office expense', accountClass: 'expense', status: 'active', version: 1 },
    { ...scope, id: `${companyId}-inactive`, code: '6999', name: 'Archived expense', accountClass: 'expense', status: 'inactive', version: 1 },
  ]
  const now = new Date()
  const periods: WorkspacePeriod[] = [-2, -1, 0, 1, 2].map((offset) => {
    const date = new Date(Date.UTC(now.getFullYear(), now.getMonth() + offset, 1))
    const key = date.toISOString().slice(0, 7)
    const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).toISOString().slice(0, 10)
    return { ...scope, key, startDate: `${key}-01`, endDate: end, status: offset === -2 ? 'locked' : offset === -1 ? 'closed' : 'open', version: 1 }
  })
  return { accounts, periods, entries: [], nextCursor: null }
}

export function createFictionalWorkspaceProvider(): AccountingWorkspaceProvider {
  const companies = new Map<string, WorkspaceData>()
  const deleted = new Map<string, Array<{ entry: CompanyJournalEntry; reason: string }>>()
  const references = new Map<string, Map<string, string>>()
  const accountEvents = new Map<string, AccountAuditEvent[]>()
  const dataFor = (id: string) => {
    if (!companyIds.includes(id)) throw new WorkspaceError('FORBIDDEN', 'This fictional company is not available.')
    let data = companies.get(id)
    if (!data) { data = createCompany(id); companies.set(id, data) }
    return data
  }
  const existing = (data: WorkspaceData, id: string, version: number) => {
    const entry = data.entries.find((item) => item.id === id)
    if (!entry || entry.status !== 'draft') throw new WorkspaceError('NOT_FOUND', 'This draft no longer exists.')
    if (entry.version !== version) throw new WorkspaceError('CONFLICT', 'This draft changed. Reload before saving.')
    const period = data.periods.find((item) => item.key === entry.periodKey)
    if (!period || period.status !== 'open') throw new WorkspaceError('CONFLICT', 'This accounting period is not open.')
    return entry
  }
  const check = (data: WorkspaceData, entry: CompanyJournalEntry) => {
    if (entry.lines.length > 200) throw new WorkspaceError('INVALID', 'A journal may contain at most 200 lines.')
    const result = validateCompanyJournalDraft({ ...entry, version: 1 }, {
      firmId, companyId: entry.companyId, accounts: data.accounts, periods: data.periods, entries: [], transactionReferences: [],
    })
    if (!result.ok) throw new WorkspaceError(result.code, result.message)
  }
  const checkReference = (companyId: string, value: string | null | undefined, id?: string) => {
    if (value == null || value === '') return
    if (!validJournalReference(value)) throw new WorkspaceError('INVALID', 'Invalid journal reference.')
    const owner = references.get(companyId)?.get(value.toLowerCase())
    if (owner && owner !== id) {
      throw new WorkspaceError('CONFLICT', 'This journal reference is already used by this company.')
    }
  }
  const reserveReference = (companyId: string, value: string | null | undefined, id: string) => {
    if (!value) return
    let reservations = references.get(companyId)
    if (!reservations) { reservations = new Map(); references.set(companyId, reservations) }
    reservations.set(value.toLowerCase(), id)
  }
  const linesFor = (companyId: string, entryId: string, lines: DraftLine[]): CompanyJournalLine[] =>
    lines.map((line) => ({ firmId, companyId, entryId, id: crypto.randomUUID(), accountId: line.accountId, debitCents: line.debitCents, creditCents: line.creditCents, memo: line.memo ?? '' }))
  const referenced = (companyId: string, id: string) => [
    ...dataFor(companyId).entries,
    ...(deleted.get(companyId) ?? []).map((item) => item.entry),
  ].some((entry) => entry.lines.some((line) => line.accountId === id))
  const checkAccount = (data: WorkspaceData, input: AccountInput, id?: string) => {
    const problem = validateAccountInput(input)
    if (problem) throw new WorkspaceError('INVALID', problem)
    if (data.accounts.some((account) => account.id !== id && (
      account.code.toLowerCase() === input.code.toLowerCase() || account.name.trim().toLowerCase() === input.name.trim().toLowerCase()
    ))) throw new WorkspaceError('CONFLICT', 'An account with this number or name already exists.')
  }
  const accountEvent = (companyId: string, current: CompanyLedgerAccount, previous?: CompanyLedgerAccount, action = 'account.update') => {
    const events = accountEvents.get(companyId) ?? []
    events.unshift({ id: crypto.randomUUID(), recordId: current.id, actorId: 'fictional-preview', action,
      previousVersion: previous?.version ?? null, resultingVersion: current.version,
      details: { ...(previous ? { previous: clone(previous) } : {}), current: clone(current) }, createdAt: new Date().toISOString() })
    accountEvents.set(companyId, events)
  }
  const accountFor = (data: WorkspaceData, id: string, expectedVersion: number) => {
    const found = data.accounts.find((account) => account.id === id)
    if (!found) throw new WorkspaceError('NOT_FOUND', 'Account unavailable.')
    if (found.version !== expectedVersion) throw new WorkspaceError('CONFLICT', 'Account changed; reload before saving.')
    return found
  }
  return {
    async load(companyId) {
      const data = clone(dataFor(companyId))
      data.accounts = data.accounts.map((account) => ({ ...account, description: account.description ?? '',
        systemManaged: account.systemManaged ?? false, hasJournalReferences: referenced(companyId, account.id) }))
      return data
    },
    async accountAudit(companyId) { dataFor(companyId); return clone((accountEvents.get(companyId) ?? []).slice(0, 100)) },
    async createAccount(companyId, input) {
      const data = dataFor(companyId)
      checkAccount(data, input)
      const account: CompanyLedgerAccount = { firmId, companyId, id: crypto.randomUUID(), ...input, name: input.name.trim(),
        description: input.description.trim(), status: 'active', version: 1, systemManaged: false, hasJournalReferences: false }
      data.accounts.push(account)
      accountEvent(companyId, account, undefined, 'account.create')
      return clone(account)
    },
    async editAccount(companyId, accountId, expectedVersion, input) {
      const data = dataFor(companyId)
      const previous = accountFor(data, accountId, expectedVersion)
      checkAccount(data, input, accountId)
      if ((previous.systemManaged || referenced(companyId, accountId))
        && (previous.code !== input.code || previous.accountClass !== input.accountClass)) {
        throw new WorkspaceError('CONFLICT', 'System or journal-referenced accounts cannot change number or type.')
      }
      const current = { ...previous, ...input, name: input.name.trim(), description: input.description.trim(), version: previous.version + 1 }
      data.accounts[data.accounts.indexOf(previous)] = current
      accountEvent(companyId, current, previous)
      return clone(current)
    },
    async archiveAccount(companyId, accountId, expectedVersion) {
      const data = dataFor(companyId)
      const previous = accountFor(data, accountId, expectedVersion)
      if (previous.status !== 'active' || previous.systemManaged || referenced(companyId, accountId)) {
        throw new WorkspaceError('CONFLICT', 'Only active accounts without system or journal references can be archived.')
      }
      const current = { ...previous, status: 'inactive' as const, version: previous.version + 1 }
      data.accounts[data.accounts.indexOf(previous)] = current
      accountEvent(companyId, current, previous, 'account.archive')
      return clone(current)
    },
    async history(companyId, _before, search = '') {
      const term = search.trim().toLowerCase()
      return { entries: clone(dataFor(companyId).entries.filter((entry) =>
        entry.memo.toLowerCase().includes(term) || entry.date.includes(term) || entry.reference?.toLowerCase().includes(term))), nextCursor: null }
    },
    async validate(companyId, entryId) {
      const data = dataFor(companyId)
      const entry = data.entries.find((item) => item.id === entryId)
      if (!entry || entry.status !== 'draft') throw new WorkspaceError('NOT_FOUND', 'This draft no longer exists.')
      check(data, entry)
      return { valid: true, version: entry.version }
    },
    async create(companyId, input) {
      const data = dataFor(companyId)
      checkReference(companyId, input.reference)
      const period = data.periods.find((item) => item.key === input.date.slice(0, 7))
      if (!period || period.version !== input.expectedPeriodVersion || period.status !== 'open') throw new WorkspaceError('CONFLICT', 'The accounting period is unavailable or changed.')
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      const entry: CompanyJournalEntry = { firmId, companyId, id, date: input.date, periodKey: period.key, reference: input.reference || null, memo: input.memo, status: 'draft', version: 1, lines: linesFor(companyId, id, input.lines), createdAt: now, updatedAt: now }
      check(data, entry)
      reserveReference(companyId, entry.reference, entry.id)
      data.entries.unshift(entry)
      return clone(entry)
    },
    async edit(companyId, entryId, input) {
      const data = dataFor(companyId)
      const entry = existing(data, entryId, input.expectedVersion)
      const date = input.date ?? entry.date
      const period = data.periods.find((item) => item.key === date.slice(0, 7))
      if (!period || period.status !== 'open' || (input.date !== undefined && period.version !== input.expectedPeriodVersion)) throw new WorkspaceError('CONFLICT', 'The accounting period is unavailable or changed.')
      const reference = input.reference === undefined ? entry.reference : input.reference || null
      checkReference(companyId, reference, entryId)
      const updated = { ...entry, date, periodKey: period.key, reference, memo: input.memo, lines: linesFor(companyId, entry.id, input.lines), version: entry.version + 1, updatedAt: new Date().toISOString() }
      check(data, updated)
      reserveReference(companyId, updated.reference, updated.id)
      data.entries[data.entries.indexOf(entry)] = updated
      return clone(updated)
    },
    async remove(companyId, entryId, expectedVersion, reason) {
      if (!reason.trim() || reason.length > 2000) throw new WorkspaceError('INVALID', 'Provide a reason for deleting this draft.')
      const data = dataFor(companyId)
      const entry = existing(data, entryId, expectedVersion)
      const archive = deleted.get(companyId) ?? []
      archive.push({ entry: clone(entry), reason: reason.trim() })
      deleted.set(companyId, archive)
      data.entries.splice(data.entries.indexOf(entry), 1)
    },
  }
}

export const fictionalWorkspaceProvider = createFictionalWorkspaceProvider()
