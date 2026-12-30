import type { Migration } from './migrations.js'

export const localQuickBooksReviewMigration: Migration = {
  version: 18,
  name: 'local_quickbooks_review_drafts',
  up: `
    CREATE TABLE ledgerops_local_quickbooks_review_drafts (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      account_id text NOT NULL CHECK (length(account_id) BETWEEN 1 AND 128),
      statement_date text NOT NULL CHECK (length(statement_date) <= 10),
      statement_balance text NOT NULL CHECK (length(statement_balance) <= 32),
      checked jsonb NOT NULL CHECK (jsonb_typeof(checked) = 'array'),
      version integer NOT NULL CHECK (version > 0),
      PRIMARY KEY (firm_id, company_id, account_id),
      FOREIGN KEY (firm_id, company_id)
        REFERENCES ledgerops_local_quickbooks_connections(firm_id, company_id) ON DELETE CASCADE
    );
    REVOKE ALL ON ledgerops_local_quickbooks_review_drafts FROM PUBLIC;
    ALTER TABLE ledgerops_local_quickbooks_review_drafts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_quickbooks_review_drafts FORCE ROW LEVEL SECURITY;
    CREATE POLICY local_quickbooks_review_company_scope ON ledgerops_local_quickbooks_review_drafts
      USING (ledgerops_company_scope_allowed(firm_id, company_id, false))
      WITH CHECK (ledgerops_company_scope_allowed(firm_id, company_id, true));
  `,
}
