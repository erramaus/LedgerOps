import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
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

  it('excludes local accounting entry points and migrations from the server build', () => {
    const files = execFileSync(process.execPath, [
      resolve('node_modules/typescript/bin/tsc'), '--project', 'tsconfig.server.json', '--listFilesOnly',
    ], { encoding: 'utf8' }).replaceAll('\\', '/').split(/\r?\n/)
    expect(files.some((file) => file.endsWith('server/index.ts'))).toBe(true)
    for (const name of ['localAccountingServer', 'localAccountingMigration', 'localJournalMigration', 'localJournalAuditMigration']) {
      expect(files.some((file) => file.endsWith(`server/${name}.ts`))).toBe(false)
    }
  })
})
