import { describe, expect, it } from 'vitest'
import { defaultJournalDate, journalReadiness, parseAmountCents } from './journalForm'
import { validJournalReference } from '../../shared/companyLedger'

const line = (accountId: string, debit: string, credit: string) => ({ accountId, debit, credit })

it('validates optional manual journal references', () => {
  expect(['', 'JE-0001', 'A/1._-'].every(validJournalReference)).toBe(true)
  expect(['-1', 'JE 1', 'é', 'x'.repeat(51)].some(validJournalReference)).toBe(false)
})

describe('defaultJournalDate', () => {
  const today = new Date(2026, 11, 14, 12)
  it('uses today in an open period and otherwise requires an explicit date', () => {
    const periods = [
      { startDate: '2025-12-01', endDate: '2025-12-31', status: 'open' },
      { startDate: '2026-12-01', endDate: '2026-12-31', status: 'open' },
    ]
    expect(defaultJournalDate(periods, today)).toBe('2026-12-14')
    expect(defaultJournalDate(periods.slice(0, 1), today)).toBe('')
    expect(defaultJournalDate([], today)).toBe('')
  })
})

describe('parseAmountCents', () => {
  it('parses whole cents and rejects invalid text', () => {
    expect(parseAmountCents('')).toBe(0)
    expect(parseAmountCents('12.5')).toBe(1250)
    expect(parseAmountCents('0.07')).toBe(7)
    expect(parseAmountCents('123456789.01')).toBe(12345678901)
    expect(parseAmountCents('1000000000.00')).toBe(100000000000)
    expect(parseAmountCents('1000000000.01')).toBeNaN()
    expect(parseAmountCents('90071992547409.91')).toBeNaN()
    expect(parseAmountCents('-5')).toBeNaN()
    expect(parseAmountCents('1.234')).toBeNaN()
    expect(parseAmountCents('abc')).toBeNaN()
  })
})

describe('journalReadiness', () => {
  it('treats an empty entry as not ready and not balanced', () => {
    const result = journalReadiness([line('', '', ''), line('', '', '')])
    expect(result.state).toBe('empty')
    expect(result.ready).toBe(false)
  })

  it('does not treat an all-zero entry as ready', () => {
    const result = journalReadiness([line('a', '0', ''), line('b', '', '0.00')])
    expect(result.ready).toBe(false)
    expect(result.state).toBe('invalid')
  })

  it('reports an unbalanced entry with the difference in cents', () => {
    const result = journalReadiness([line('a', '100.10', ''), line('b', '', '100.00')])
    expect(result.state).toBe('unbalanced')
    expect(result.differenceCents).toBe(10)
    expect(result.ready).toBe(false)
  })

  it('requires an account on every line', () => {
    const result = journalReadiness([line('a', '50', ''), line('', '', '50')])
    expect(result.ready).toBe(false)
    expect(result.reasons.join(' ')).toContain('Line 2: choose an account.')
  })

  it('rejects a line with both a debit and a credit', () => {
    expect(journalReadiness([line('a', '5', '5'), line('b', '5', '')]).ready).toBe(false)
  })

  it('accepts a valid balanced entry using integer cents', () => {
    const result = journalReadiness([line('a', '0.10', ''), line('b', '0.20', ''), line('c', '', '0.30')])
    expect(result).toMatchObject({ debitCents: 30, creditCents: 30, differenceCents: 0, state: 'balanced', ready: true, reasons: [] })
  })

  it('rejects balanced totals above the ledger limit', () => {
    const result = journalReadiness([line('a', '1000000000', ''), line('b', '0.01', ''), line('c', '', '1000000000'), line('d', '', '0.01')])
    expect(result).toMatchObject({ debitCents: 100000000001, creditCents: 100000000001, state: 'invalid', ready: false })
    expect(result.reasons).toContain('Journal totals exceed the $1 billion limit.')
  })
})
