import { describe, expect, it } from 'vitest'
import { validateStatementImport, type StatementImportInput } from './statementImport.js'

const statement: StatementImportInput = {
  fileName: 'fictional-bank.csv',
  csv: 'Date,Description,Debit,Credit\n2026-01-03,"Office, supplies",20.00,\n2026-01-10,Deposit,,50.00\n',
  periodStart: '2026-01-01', periodEnd: '2026-01-31', currency: 'USD',
  openingBalance: '100.00', closingBalance: '130.00',
  mapping: { hasHeader: true, date: 0, description: 1, debit: 2, credit: 3,
    debitMeans: 'decrease', positiveMeans: 'increase', dateFormat: 'auto' },
}

describe('statement import validation', () => {
  it('maps fictional bank and card CSVs with explicit balance direction', () => {
    const bank = validateStatementImport(statement)
    expect(bank.balancesVerified).toBe(true)
    expect(bank.lines.map((line) => [line.description, line.amountCents, line.direction]))
      .toEqual([['Office, supplies', 2000, 'decrease'], ['Deposit', 5000, 'increase']])
    const card = validateStatementImport({ ...statement, closingBalance: '70.00',
      mapping: { ...statement.mapping, debitMeans: 'increase' } })
    expect(card.lines.map((line) => line.direction)).toEqual(['increase', 'decrease'])
  })

  it('supports signed amounts and never claims unprovided balances were verified', () => {
    const result = validateStatementImport({ ...statement, csv: 'Date,Description,Amount\n2026-01-03,Coffee,-20.00',
      openingBalance: '', closingBalance: '', mapping: { hasHeader: true, date: 0, description: 1, amount: 2,
        debitMeans: 'decrease', positiveMeans: 'increase', dateFormat: 'auto' } })
    expect(result.balancesVerified).toBe(false)
    expect(result.lines[0]).toMatchObject({ amountCents: 2000, direction: 'decrease' })
  })

  it('rejects mismatched balances and transactions outside the declared period', () => {
    expect(() => validateStatementImport({ ...statement, closingBalance: '129.99' })).toThrow('does not equal')
    expect(() => validateStatementImport({ ...statement, periodEnd: '2026-01-05' })).toThrow('outside the statement period')
  })

  it('requires explicit dates when the input is ambiguous', () => {
    const ambiguous = { ...statement, csv: statement.csv.replace('2026-01-03', '01/03/2026') }
    expect(() => validateStatementImport(ambiguous)).toThrow('ambiguous')
    expect(validateStatementImport({ ...ambiguous, mapping: { ...statement.mapping, dateFormat: 'MDY' } }).lines[0].date).toBe('2026-01-03')
  })

  it('rejects unsafe column mappings, malformed CSV, and excessive file size', () => {
    expect(() => validateStatementImport({ ...statement, mapping: { ...statement.mapping, date: 1 } })).toThrow('different column')
    expect(() => validateStatementImport({ ...statement, csv: 'Date,Description,Debit,Credit\n2026-01-03,invalid"quote,20,' })).toThrow('unexpected quote')
    expect(() => validateStatementImport({ ...statement, csv: 'x'.repeat(64001) })).toThrow('invalid')
  })

  it('accepts 5,000 headerless transactions but rejects the next row', () => {
    const headerless = { ...statement, csv: '1/1/26,x,1\n'.repeat(5000), openingBalance: '', closingBalance: '',
      mapping: { ...statement.mapping, hasHeader: false, amount: 2, debit: undefined, credit: undefined } }
    expect(validateStatementImport(headerless).lines).toHaveLength(5000)
    expect(() => validateStatementImport({ ...headerless, csv: `${headerless.csv}1/1/26,x,1` })).toThrow('more than 5000')
  })
})
