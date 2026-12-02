import { describe, expect, it } from 'vitest'
import { companyLedgerDatabaseUrl } from './companyLedgerDatabase.js'

describe('company ledger database configuration', () => {
  it('requires the dedicated URL and never falls back to the general application URL', () => {
    expect(() => companyLedgerDatabaseUrl({ DATABASE_URL: 'postgresql://general:secret@localhost/app' }))
      .toThrow('LEDGEROPS_LEDGER_DATABASE_URL')
  })

  it('accepts only a PostgreSQL URL with a host and explicit runtime role', () => {
    expect(companyLedgerDatabaseUrl({
      LEDGEROPS_LEDGER_DATABASE_URL: 'postgresql://ledger_runtime:secret@127.0.0.1:5432/ledger',
    })).toBe('postgresql://ledger_runtime:secret@127.0.0.1:5432/ledger')
    for (const value of [
      'https://ledger_runtime:secret@db.example/ledger',
      'postgresql:///ledger',
      'postgresql://@db.example/ledger',
    ]) {
      expect(() => companyLedgerDatabaseUrl({ LEDGEROPS_LEDGER_DATABASE_URL: value }))
        .toThrow('LEDGEROPS_LEDGER_DATABASE_URL')
    }
  })
})
