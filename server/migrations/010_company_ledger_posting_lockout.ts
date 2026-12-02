import type { Migration } from '../migrations.js'

export const companyLedgerPostingLockoutMigration: Migration = {
  version: 10,
  name: 'company_ledger_posting_lockout',
  up: `
    ALTER TABLE company_journal_entries
      ADD CONSTRAINT company_journal_posting_disabled
      CHECK (status <> 'posted') NOT VALID;
    ALTER TABLE company_journal_entries
      VALIDATE CONSTRAINT company_journal_posting_disabled;
  `,
}
