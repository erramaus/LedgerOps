import { describe, expect, it } from 'vitest'
import {
  validateCompanyJournalDraft,
  type CompanyJournalEntry,
  type CompanyLedgerSnapshot,
} from './companyLedger.js'

const firmId = 'fictional-firm'
const companyId = 'fictional-company'

const snapshot = (): CompanyLedgerSnapshot => ({
  firmId,
  companyId,
  accounts: [
    { firmId, companyId, id: 'cash', code: '1000', name: 'Cash', accountClass: 'asset', status: 'active', version: 1 },
    { firmId, companyId, id: 'equity', code: '3000', name: 'Equity', accountClass: 'equity', status: 'active', version: 1 },
  ],
  periods: [{ firmId, companyId, key: '2026-04', status: 'open', version: 1 }],
  entries: [],
  transactionReferences: [],
})

const draft = (): CompanyJournalEntry => ({
  firmId,
  companyId,
  id: 'fictional-entry-1',
  periodKey: '2026-04',
  date: '2026-04-30',
  memo: 'Fictional opening balance',
  status: 'draft',
  version: 1,
  createdAt: '2026-04-30T12:00:00.000Z',
  updatedAt: '2026-04-30T12:00:00.000Z',
  lines: [
    { firmId, companyId, id: 'line-1', entryId: 'fictional-entry-1', accountId: 'cash', debitCents: 5000, creditCents: 0, memo: '' },
    { firmId, companyId, id: 'line-2', entryId: 'fictional-entry-1', accountId: 'equity', debitCents: 0, creditCents: 5000, memo: '' },
  ],
})

describe('company-owned ledger domain contract', () => {
  it('accepts a balanced draft scoped to an active chart and open period', () => {
    expect(validateCompanyJournalDraft(draft(), snapshot())).toEqual({ ok: true })
  })

  it('rejects unbalanced, fractional, negative and two-sided journal lines', () => {
    const book = snapshot()
    const entry = draft()
    expect(validateCompanyJournalDraft({ ...entry, lines: [{ ...entry.lines[0], debitCents: 5001 }, entry.lines[1]] }, book))
      .toMatchObject({ ok: false, code: 'INVALID' })
    for (const invalidAmount of [1.5, -1]) {
      expect(validateCompanyJournalDraft({
        ...entry,
        lines: [{ ...entry.lines[0], debitCents: invalidAmount }, entry.lines[1]],
      }, book)).toMatchObject({ ok: false, code: 'INVALID' })
    }
    expect(validateCompanyJournalDraft({
      ...entry,
      lines: [{ ...entry.lines[0], creditCents: 1 }, entry.lines[1]],
    }, book)).toMatchObject({ ok: false, code: 'INVALID' })
  })

  it('rejects journal totals above the approved one-billion-dollar cap', () => {
    const entry = draft()
    const line = entry.lines[0]
    const secondLine = entry.lines[1]
    expect(validateCompanyJournalDraft({
      ...entry,
      lines: [
        { ...line, debitCents: 60_000_000_000 },
        { ...line, id: 'line-3', debitCents: 50_000_000_000 },
        { ...secondLine, creditCents: 60_000_000_000 },
        { ...secondLine, id: 'line-4', creditCents: 50_000_000_000 },
      ],
    }, snapshot())).toMatchObject({ ok: false, code: 'INVALID' })
  })

  it('rejects cross-company records, unknown or inactive accounts, and closed periods', () => {
    const entry = draft()
    const otherScope = { ...snapshot(), companyId: 'other-company' }
    expect(validateCompanyJournalDraft(entry, otherScope)).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect(validateCompanyJournalDraft({
      ...entry,
      lines: [{ ...entry.lines[0], accountId: 'other-company-account' }, entry.lines[1]],
    }, snapshot())).toMatchObject({ ok: false, code: 'INVALID' })
    expect(validateCompanyJournalDraft({
      ...entry,
      lines: [{ ...entry.lines[0], companyId: 'other-company' }, entry.lines[1]],
    }, snapshot())).toMatchObject({ ok: false, code: 'INVALID' })
    const closed = {
      ...snapshot(),
      periods: snapshot().periods.map((period) => ({ ...period, status: 'closed' as const })),
    }
    expect(validateCompanyJournalDraft(entry, closed)).toMatchObject({ ok: false, code: 'CONFLICT' })
    const locked = {
      ...snapshot(),
      periods: [{ ...snapshot().periods[0], status: 'locked' as const }],
    }
    expect(validateCompanyJournalDraft(entry, locked)).toMatchObject({ ok: false, code: 'CONFLICT' })
  })

  it('requires adjustment references to a posted same-company entry', () => {
    const entry = { ...draft(), adjustment: { kind: 'correction' as const, originalEntryId: 'missing-entry' } }
    expect(validateCompanyJournalDraft(entry, snapshot())).toMatchObject({ ok: false, code: 'CONFLICT' })
    const foreign = {
      ...entry,
      adjustment: { kind: 'correction' as const, originalEntryId: 'original' },
    }
    const original: CompanyJournalEntry = {
      ...draft(),
      id: 'original',
      status: 'posted',
      lines: draft().lines.map((line) => ({ ...line, entryId: 'original' })),
      adjustment: undefined,
    }
    const book: CompanyLedgerSnapshot = {
      ...snapshot(),
      entries: [original],
    }
    expect(validateCompanyJournalDraft(foreign, book)).toEqual({ ok: true })
    const foreignBook: CompanyLedgerSnapshot = {
      ...book,
      entries: book.entries.map((original) => ({ ...original, companyId: 'other-company' })),
    }
    expect(validateCompanyJournalDraft(foreign, foreignBook)).toMatchObject({ ok: false, code: 'CONFLICT' })
  })

  it('allows only exact, single reversals of posted entries', () => {
    const entry = draft()
    const original: CompanyJournalEntry = {
      ...entry,
      id: 'original',
      status: 'posted',
      lines: entry.lines.map((line) => ({ ...line, entryId: 'original' })),
    }
    const reversal: CompanyJournalEntry = {
      ...entry,
      id: 'reversal',
      adjustment: { kind: 'reversal', originalEntryId: original.id },
      lines: entry.lines.map((line, index) => ({
        ...line,
        id: `reverse-line-${index}`,
        entryId: 'reversal',
        debitCents: line.creditCents,
        creditCents: line.debitCents,
      })),
    }
    const book = { ...snapshot(), entries: [original] }
    expect(validateCompanyJournalDraft(reversal, book)).toEqual({ ok: true })
    expect(validateCompanyJournalDraft({
      ...reversal,
      lines: reversal.lines.map((line, index) => index ? line : { ...line, debitCents: 4999 }),
    }, book)).toMatchObject({ ok: false, code: 'INVALID' })
    const alreadyReversed = { ...book, entries: [original, { ...reversal, status: 'posted' as const }] }
    expect(validateCompanyJournalDraft(reversal, alreadyReversed)).toMatchObject({ ok: false, code: 'CONFLICT' })
  })

  it('documents QuickBooks transaction references as external pointers only', () => {
    const book: CompanyLedgerSnapshot = {
      ...snapshot(),
      transactionReferences: [{
        firmId,
        companyId,
        id: 'reference-1',
        entryId: 'fictional-entry-1',
        source: 'quickbooks-sandbox',
        sourceRecordId: 'sandbox-transaction-17',
        sourceVersion: 'SyncToken-2',
      }],
    }
    expect(book.transactionReferences[0].source).toBe('quickbooks-sandbox')
    expect(validateCompanyJournalDraft(draft(), book)).toEqual({ ok: true })
  })

  it('rejects transaction references outside the company or without a matching entry', () => {
    const entry = draft()
    const book = {
      ...snapshot(),
      transactionReferences: [{
        firmId,
        companyId,
        id: 'reference-1',
        entryId: 'missing-entry',
        source: 'internal' as const,
        sourceRecordId: 'source-1',
        sourceVersion: '1',
      }],
    }
    expect(validateCompanyJournalDraft(entry, book)).toMatchObject({ ok: false, code: 'INVALID' })
    expect(validateCompanyJournalDraft(entry, {
      ...book,
      transactionReferences: book.transactionReferences.map((reference) => ({ ...reference, companyId: 'other-company' })),
    })).toMatchObject({ ok: false, code: 'INVALID' })
  })
})
