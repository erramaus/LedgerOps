import type { Migration } from './migrations.js'

// Applied only to the isolated local accounting workspace.
export const localJournalAuditMigration: Migration = {
  version: 15,
  name: 'local_journal_audit_history',
  up: `
    CREATE INDEX company_journal_audit_local_chronology
      ON company_ledger_audit (firm_id, company_id, created_at DESC, id DESC)
      WHERE record_type = 'journal-entry';

    CREATE TABLE ledgerops_local_journal_validations (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      entry_id uuid NOT NULL,
      actor_id uuid NOT NULL,
      entry_version integer NOT NULL CHECK (entry_version > 0),
      valid boolean NOT NULL,
      details jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object'),
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (firm_id, company_id, entry_id)
        REFERENCES company_journal_entries(firm_id, company_id, id),
      FOREIGN KEY (firm_id, actor_id) REFERENCES firm_memberships(firm_id, user_id)
    );
    CREATE INDEX ledgerops_local_validation_chronology
      ON ledgerops_local_journal_validations (firm_id, company_id, created_at DESC, id DESC);
    ALTER TABLE ledgerops_local_journal_validations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_journal_validations FORCE ROW LEVEL SECURITY;
    CREATE POLICY local_validation_read ON ledgerops_local_journal_validations FOR SELECT
      USING (ledgerops_company_scope_allowed(firm_id, company_id, false));
    CREATE POLICY local_validation_insert ON ledgerops_local_journal_validations FOR INSERT
      WITH CHECK (ledgerops_company_scope_allowed(firm_id, company_id, false));

    CREATE FUNCTION ledgerops_local_validation_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE claims jsonb; current_version integer; current_status text;
    BEGIN
      NEW.created_at := now();
      claims := ledgerops_company_context_claims();
      IF claims IS NULL OR claims->>'userId' IS DISTINCT FROM NEW.actor_id::text THEN
        RAISE EXCEPTION 'validation actor must match the signed context' USING ERRCODE = '42501';
      END IF;
      SELECT version, status INTO current_version, current_status FROM company_journal_entries
        WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND id = NEW.entry_id;
      IF current_version IS DISTINCT FROM NEW.entry_version OR current_status IS DISTINCT FROM 'draft' THEN
        RAISE EXCEPTION 'validation requires the current draft version' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER local_validation_actor BEFORE INSERT ON ledgerops_local_journal_validations
      FOR EACH ROW EXECUTE FUNCTION ledgerops_local_validation_guard();
    CREATE TRIGGER local_validation_immutable BEFORE UPDATE OR DELETE ON ledgerops_local_journal_validations
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
    CREATE TRIGGER local_validation_no_truncate BEFORE TRUNCATE ON ledgerops_local_journal_validations
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
  `,
}
