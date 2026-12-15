import type { AccountClass } from './accounting.js'
import { isValidIsoDate, PERIOD_KEY_PATTERN } from './period.js'

export type CompanyLedgerScope = {
  firmId: string
  companyId: string
}

export type CompanyLedgerAccount = CompanyLedgerScope & {
  id: string
  code: string
  name: string
  accountClass: AccountClass
  status: 'active' | 'inactive'
  version: number
  description?: string
  systemManaged?: boolean
  hasJournalReferences?: boolean
}

export type CompanyAccountingPeriod = CompanyLedgerScope & {
  key: string
  status: 'open' | 'closed' | 'locked'
  version: number
}

export type CompanyJournalLine = CompanyLedgerScope & {
  id: string
  entryId: string
  accountId: string
  debitCents: number
  creditCents: number
  memo: string
}

export type CompanyJournalAdjustment = {
  kind: 'reversal' | 'correction'
  originalEntryId: string
}

export type CompanyJournalEntry = CompanyLedgerScope & {
  id: string
  periodKey: string
  date: string
  reference?: string | null
  memo: string
  status: 'draft' | 'posted'
  version: number
  lines: CompanyJournalLine[]
  adjustment?: CompanyJournalAdjustment
  createdAt: string
  updatedAt: string
}

export type CompanyTransactionReference = CompanyLedgerScope & {
  id: string
  entryId: string
  source: 'internal' | 'quickbooks-sandbox' | 'quickbooks-production'
  sourceRecordId: string
  sourceVersion: string
}

export type CompanyLedgerAuditEvent = CompanyLedgerScope & {
  id: string
  recordType: 'account' | 'period' | 'journal-entry'
  recordId: string
  actorId: string
  action: 'account.create' | 'account.update' | 'period.close' | 'journal.draft' | 'journal.update' | 'journal.post' | 'journal.reverse' | 'journal.correct'
  previousVersion: number | null
  resultingVersion: number
  occurredAt: string
  details: Readonly<Record<string, unknown>>
}

export type CompanyLedgerSnapshot = CompanyLedgerScope & {
  accounts: readonly CompanyLedgerAccount[]
  periods: readonly CompanyAccountingPeriod[]
  entries: readonly CompanyJournalEntry[]
  transactionReferences: readonly CompanyTransactionReference[]
}

export type CompanyJournalDraftResult =
  | { ok: true }
  | { ok: false; code: 'INVALID' | 'CONFLICT'; message: string }

const stableId = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,299}$/
const accountClasses: AccountClass[] = ['asset', 'liability', 'equity', 'income', 'cogs', 'expense', 'other_income', 'other_expense']
export const MAX_COMPANY_JOURNAL_TOTAL_CENTS = 100_000_000_000
export const validJournalReference = (value: string) => value === '' || /^[A-Za-z0-9][A-Za-z0-9._/-]{0,49}$/.test(value)
const isoTimestamp = (value: string) => {
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}
const invalid = (message: string): CompanyJournalDraftResult => ({ ok: false, code: 'INVALID', message })
const conflict = (message: string): CompanyJournalDraftResult => ({ ok: false, code: 'CONFLICT', message })

/**
 * Validate a prospective draft against a fresh company-owned snapshot.
 * This is a domain preflight only; it does not authorize or persist a journal.
 */
export function validateCompanyJournalDraft(
  entry: CompanyJournalEntry,
  snapshot: CompanyLedgerSnapshot,
): CompanyJournalDraftResult {
  if (!entry || !snapshot || entry.status !== 'draft'
    || !stableId.test(entry.id) || typeof entry.memo !== 'string' || entry.memo.trim().length === 0 || entry.memo.length > 2000
    || !stableId.test(entry.firmId) || !stableId.test(entry.companyId)
    || !Number.isSafeInteger(entry.version) || entry.version !== 1
    || !isoTimestamp(entry.createdAt) || !isoTimestamp(entry.updatedAt)
    || !isValidIsoDate(entry.date) || !PERIOD_KEY_PATTERN.test(entry.periodKey)
    || entry.periodKey !== entry.date.slice(0, 7) || !Array.isArray(entry.lines) || entry.lines.length < 2) {
    return invalid('The journal draft has invalid identity, date, period, version or lines.')
  }
  if (entry.firmId !== snapshot.firmId || entry.companyId !== snapshot.companyId) {
    return conflict('The journal draft is outside the authorized company scope.')
  }
  if (snapshot.entries.some((existing) => existing.id === entry.id)) return conflict('The journal entry ID already exists.')

  const period = snapshot.periods.find((candidate) => candidate.key === entry.periodKey)
  if (!period || period.firmId !== snapshot.firmId || period.companyId !== snapshot.companyId) {
    return conflict('The accounting period is unavailable for this company.')
  }
  if (period.status !== 'open') return conflict('The accounting period is not open.')

  const accountIds = new Set<string>()
  for (const account of snapshot.accounts) {
    if (account.firmId !== snapshot.firmId || account.companyId !== snapshot.companyId
      || !stableId.test(account.id) || !stableId.test(account.code)
      || !accountClasses.includes(account.accountClass)
      || !Number.isSafeInteger(account.version) || account.version < 1) {
      return invalid('The company chart of accounts is invalid.')
    }
    if (accountIds.has(account.id)) return invalid('The company chart contains duplicate account IDs.')
    accountIds.add(account.id)
  }
  const entriesById = new Map(snapshot.entries.map((existing) => [existing.id, existing]))
  entriesById.set(entry.id, entry)
  const transactionReferences = new Set<string>()
  for (const reference of snapshot.transactionReferences) {
    const linkedEntry = entriesById.get(reference.entryId)
    if (reference.firmId !== snapshot.firmId || reference.companyId !== snapshot.companyId
      || !stableId.test(reference.id) || !stableId.test(reference.sourceRecordId)
      || !stableId.test(reference.sourceVersion)
      || !['internal', 'quickbooks-sandbox', 'quickbooks-production'].includes(reference.source)
      || !linkedEntry || linkedEntry.firmId !== snapshot.firmId || linkedEntry.companyId !== snapshot.companyId) {
      return invalid('A transaction reference is invalid or outside the company ledger.')
    }
    const referenceKey = `${reference.source}:${reference.sourceRecordId}`
    if (transactionReferences.has(referenceKey)) return invalid('A source transaction may be referenced only once per company.')
    transactionReferences.add(referenceKey)
  }

  let debits = 0
  let credits = 0
  const lineIds = new Set<string>()
  for (const line of entry.lines) {
    if (line.firmId !== snapshot.firmId || line.companyId !== snapshot.companyId || line.entryId !== entry.id
      || !stableId.test(line.id) || !stableId.test(line.accountId) || line.memo.length > 1000
      || lineIds.has(line.id)) {
      return invalid('A journal line has invalid or cross-company ownership.')
    }
    lineIds.add(line.id)
    const account = snapshot.accounts.find((candidate) => candidate.id === line.accountId)
    if (!account || account.status !== 'active') return invalid('A journal line references an unavailable company account.')
    if (!Number.isSafeInteger(line.debitCents) || !Number.isSafeInteger(line.creditCents)
      || line.debitCents < 0 || line.creditCents < 0
      || (line.debitCents > 0 && line.creditCents > 0)
      || (line.debitCents === 0 && line.creditCents === 0)) {
      return invalid('Journal amounts must be positive whole cents on exactly one side of each line.')
    }
    debits += line.debitCents
    credits += line.creditCents
    if (!Number.isSafeInteger(debits) || !Number.isSafeInteger(credits)
      || debits > MAX_COMPANY_JOURNAL_TOTAL_CENTS || credits > MAX_COMPANY_JOURNAL_TOTAL_CENTS) {
      return invalid('Journal totals exceed the approved maximum.')
    }
  }
  if (debits !== credits) return invalid('Journal debits and credits must balance.')

  if (entry.adjustment) {
    const { kind, originalEntryId } = entry.adjustment
    if (!stableId.test(originalEntryId) || originalEntryId === entry.id
      || (kind !== 'reversal' && kind !== 'correction')) {
      return invalid('The journal adjustment reference is invalid.')
    }
    const original = snapshot.entries.find((candidate) => candidate.id === originalEntryId)
    if (!original || original.status !== 'posted'
      || original.firmId !== snapshot.firmId || original.companyId !== snapshot.companyId) {
      return conflict('A journal adjustment must reference a posted entry in the same company.')
    }
    if (kind === 'reversal') {
      const alreadyReversed = snapshot.entries.some((candidate) =>
        candidate.adjustment?.kind === 'reversal' && candidate.adjustment.originalEntryId === original.id)
      const originalLines = original.lines
        .map((line) => `${line.accountId}:${line.debitCents}:${line.creditCents}`)
        .sort()
      const reversalLines = entry.lines
        .map((line) => `${line.accountId}:${line.creditCents}:${line.debitCents}`)
        .sort()
      if (alreadyReversed || originalLines.length !== reversalLines.length
        || originalLines.some((line, index) => line !== reversalLines[index])) {
        return conflict('A reversal must exactly offset one unreversed posted entry.')
      }
    }
  }

  return { ok: true }
}
