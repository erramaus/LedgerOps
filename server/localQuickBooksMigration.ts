import type { Migration } from './migrations.js'

// This migration is available only through the explicitly enabled local workspace.
export const localQuickBooksMigration: Migration = {
  version: 17,
  name: 'local_quickbooks_connections',
  up: `
    CREATE TABLE ledgerops_local_quickbooks_configuration (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      realm_key_verifier bytea NOT NULL CHECK (octet_length(realm_key_verifier) = 32)
    );
    REVOKE ALL ON ledgerops_local_quickbooks_configuration FROM PUBLIC;
    CREATE TABLE ledgerops_local_quickbooks_connections (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      realm_fingerprint bytea NOT NULL UNIQUE CHECK (octet_length(realm_fingerprint) = 32),
      protected_tokens bytea NOT NULL,
      PRIMARY KEY (firm_id, company_id),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id)
    );
    REVOKE ALL ON ledgerops_local_quickbooks_connections FROM PUBLIC;
    ALTER TABLE ledgerops_local_quickbooks_connections ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_quickbooks_connections FORCE ROW LEVEL SECURITY;
    CREATE POLICY local_quickbooks_company_scope ON ledgerops_local_quickbooks_connections
      USING (ledgerops_company_scope_allowed(firm_id, company_id, false))
      WITH CHECK (ledgerops_company_scope_allowed(firm_id, company_id, true));
  `,
}
