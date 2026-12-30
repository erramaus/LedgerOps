import type { Migration } from './migrations.js'

export const localStatementImportMigration: Migration = {
  version: 20,
  name: 'local_statement_imports',
  up: `
    CREATE TABLE ledgerops_local_statement_imports (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      realm_fingerprint bytea NOT NULL CHECK (octet_length(realm_fingerprint) = 32),
      account_id text NOT NULL CHECK (length(account_id) BETWEEN 1 AND 128),
      period_start date NOT NULL,
      period_end date NOT NULL CHECK (period_end >= period_start),
      raw_fingerprint bytea NOT NULL CHECK (octet_length(raw_fingerprint) = 32),
      normalized_fingerprint bytea NOT NULL CHECK (octet_length(normalized_fingerprint) = 32),
      file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
      currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
      currency_verified boolean NOT NULL,
      opening_cents bigint,
      closing_cents bigint,
      mapping jsonb NOT NULL CHECK (jsonb_typeof(mapping) = 'object'),
      lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
      confirmed_overlaps jsonb NOT NULL CHECK (jsonb_typeof(confirmed_overlaps) = 'array'),
      actor_id uuid NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id),
      FOREIGN KEY (firm_id, actor_id) REFERENCES firm_memberships(firm_id, user_id),
      UNIQUE (firm_id, company_id, realm_fingerprint, account_id, normalized_fingerprint),
      UNIQUE (firm_id, company_id, realm_fingerprint, account_id, id)
    );
    REVOKE ALL ON ledgerops_local_statement_imports FROM PUBLIC;
    ALTER TABLE ledgerops_local_statement_imports ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_statement_imports FORCE ROW LEVEL SECURITY;
    CREATE POLICY local_statement_imports_scope ON ledgerops_local_statement_imports
      USING (ledgerops_company_scope_allowed(firm_id, company_id, false))
      WITH CHECK (ledgerops_company_scope_allowed(firm_id, company_id, true));
    CREATE TRIGGER local_statement_imports_actor BEFORE INSERT ON ledgerops_local_statement_imports
      FOR EACH ROW EXECUTE FUNCTION ledgerops_local_qb_history_actor_guard();
    CREATE TRIGGER local_statement_imports_immutable BEFORE UPDATE OR DELETE ON ledgerops_local_statement_imports
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
    CREATE TRIGGER local_statement_imports_no_truncate BEFORE TRUNCATE ON ledgerops_local_statement_imports
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
    CREATE TABLE ledgerops_local_statement_matches (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      realm_fingerprint bytea NOT NULL,
      account_id text NOT NULL,
      import_id uuid NOT NULL,
      line_id text NOT NULL CHECK (line_id ~ '^line-[1-9][0-9]{0,3}$'),
      version integer NOT NULL CHECK (version > 0),
      action text NOT NULL CHECK (action IN ('confirmed', 'removed')),
      entity text NOT NULL,
      transaction_id text NOT NULL,
      reason text NOT NULL CHECK (length(reason) <= 1000),
      actor_id uuid NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (firm_id,company_id,realm_fingerprint,account_id,import_id,line_id,version),
      FOREIGN KEY (firm_id,company_id,realm_fingerprint,account_id,import_id)
        REFERENCES ledgerops_local_statement_imports(firm_id,company_id,realm_fingerprint,account_id,id),
      FOREIGN KEY (firm_id,actor_id) REFERENCES firm_memberships(firm_id,user_id)
    );
    REVOKE ALL ON ledgerops_local_statement_matches FROM PUBLIC;
    ALTER TABLE ledgerops_local_statement_matches ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_statement_matches FORCE ROW LEVEL SECURITY;
    CREATE POLICY local_statement_matches_scope ON ledgerops_local_statement_matches
      USING (ledgerops_company_scope_allowed(firm_id, company_id, false))
      WITH CHECK (ledgerops_company_scope_allowed(firm_id, company_id, true));
    CREATE TRIGGER local_statement_matches_actor BEFORE INSERT ON ledgerops_local_statement_matches
      FOR EACH ROW EXECUTE FUNCTION ledgerops_local_qb_history_actor_guard();
    CREATE TRIGGER local_statement_matches_immutable BEFORE UPDATE OR DELETE ON ledgerops_local_statement_matches
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
    CREATE TRIGGER local_statement_matches_no_truncate BEFORE TRUNCATE ON ledgerops_local_statement_matches
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
  `,
}
