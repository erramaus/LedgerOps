import type { Migration } from './migrations.js'

export const localQuickBooksHistoryMigration: Migration = {
  version: 19,
  name: 'local_quickbooks_review_history',
  up: `
    CREATE TABLE ledgerops_local_qb_reconciliation_history (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      realm_fingerprint bytea NOT NULL CHECK (octet_length(realm_fingerprint) = 32),
      account_id text NOT NULL CHECK (length(account_id) BETWEEN 1 AND 128),
      period_start date NOT NULL,
      period_end date NOT NULL CHECK (period_end >= period_start),
      version integer NOT NULL CHECK (version > 0),
      statement_balance text NOT NULL CHECK (length(statement_balance) <= 32),
      checked jsonb NOT NULL CHECK (jsonb_typeof(checked) = 'array'),
      actor_id uuid NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (firm_id, company_id, realm_fingerprint, account_id, period_start, period_end, version),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id),
      FOREIGN KEY (firm_id, actor_id) REFERENCES firm_memberships(firm_id, user_id)
    );
    CREATE TABLE ledgerops_local_qb_review_history (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      realm_fingerprint bytea NOT NULL CHECK (octet_length(realm_fingerprint) = 32),
      period text NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
      step text NOT NULL CHECK (step = 'statements'),
      version integer NOT NULL CHECK (version > 0),
      action text NOT NULL CHECK (action IN ('signed', 'reopened')),
      actor_id uuid NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      fingerprint text NOT NULL CHECK (length(fingerprint) <= 64),
      evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
      note text NOT NULL CHECK (length(note) <= 1000),
      PRIMARY KEY (firm_id, company_id, realm_fingerprint, period, step, version),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id),
      FOREIGN KEY (firm_id, actor_id) REFERENCES firm_memberships(firm_id, user_id)
    );
    REVOKE ALL ON ledgerops_local_qb_reconciliation_history, ledgerops_local_qb_review_history FROM PUBLIC;
    ALTER TABLE ledgerops_local_qb_reconciliation_history ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_qb_reconciliation_history FORCE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_qb_review_history ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_qb_review_history FORCE ROW LEVEL SECURITY;
    CREATE POLICY local_qb_reconciliation_history_scope ON ledgerops_local_qb_reconciliation_history
      USING (ledgerops_company_scope_allowed(firm_id, company_id, false))
      WITH CHECK (ledgerops_company_scope_allowed(firm_id, company_id, true));
    CREATE POLICY local_qb_review_history_scope ON ledgerops_local_qb_review_history
      USING (ledgerops_company_scope_allowed(firm_id, company_id, false))
      WITH CHECK (ledgerops_company_scope_allowed(firm_id, company_id, true));
    CREATE FUNCTION ledgerops_local_qb_history_actor_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE claims jsonb;
    BEGIN
      claims := ledgerops_company_context_claims();
      IF claims IS NULL OR claims->>'userId' IS DISTINCT FROM NEW.actor_id::text THEN
        RAISE EXCEPTION 'history actor must match the signed context' USING ERRCODE = '42501';
      END IF;
      NEW.recorded_at := clock_timestamp();
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER local_qb_reconciliation_history_actor BEFORE INSERT ON ledgerops_local_qb_reconciliation_history
      FOR EACH ROW EXECUTE FUNCTION ledgerops_local_qb_history_actor_guard();
    CREATE TRIGGER local_qb_review_history_actor BEFORE INSERT ON ledgerops_local_qb_review_history
      FOR EACH ROW EXECUTE FUNCTION ledgerops_local_qb_history_actor_guard();
    CREATE TRIGGER local_qb_reconciliation_history_immutable BEFORE UPDATE OR DELETE ON ledgerops_local_qb_reconciliation_history
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
    CREATE TRIGGER local_qb_review_history_immutable BEFORE UPDATE OR DELETE ON ledgerops_local_qb_review_history
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
    CREATE TRIGGER local_qb_reconciliation_history_no_truncate BEFORE TRUNCATE ON ledgerops_local_qb_reconciliation_history
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
    CREATE TRIGGER local_qb_review_history_no_truncate BEFORE TRUNCATE ON ledgerops_local_qb_review_history
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
  `,
}
