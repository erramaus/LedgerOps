import type { Migration } from './migrations.js'

// Applied only to the isolated local accounting workspace after local migration 13.
export const localJournalMigration: Migration = {
  version: 14,
  name: 'local_journal_references_and_dates',
  up: `
    ALTER TABLE company_journal_entries ADD COLUMN reference text
      CHECK (reference IS NULL OR reference ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,49}$');
    CREATE UNIQUE INDEX company_journal_local_reference
      ON company_journal_entries(firm_id, company_id, lower(reference))
      WHERE reference IS NOT NULL;
    CREATE TABLE ledgerops_local_journal_references (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      normalized_reference text NOT NULL,
      entry_id uuid NOT NULL,
      PRIMARY KEY (firm_id, company_id, normalized_reference),
      FOREIGN KEY (firm_id, company_id, entry_id)
        REFERENCES company_journal_entries(firm_id, company_id, id) DEFERRABLE INITIALLY DEFERRED
    );
    ALTER TABLE ledgerops_local_journal_references ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_journal_references FORCE ROW LEVEL SECURITY;
    CREATE POLICY local_journal_reference_scope ON ledgerops_local_journal_references
      USING (ledgerops_company_scope_allowed(firm_id, company_id, true))
      WITH CHECK (ledgerops_company_scope_allowed(firm_id, company_id, true));

    CREATE FUNCTION ledgerops_local_reserve_journal_reference() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
    DECLARE reserved_id uuid;
    BEGIN
      IF NEW.reference IS NULL THEN RETURN NEW; END IF;
      EXECUTE format(
        'INSERT INTO %I.ledgerops_local_journal_references AS r
           (firm_id, company_id, normalized_reference, entry_id) VALUES ($1,$2,lower($3),$4)
         ON CONFLICT (firm_id, company_id, normalized_reference) DO UPDATE SET entry_id = r.entry_id
           WHERE r.entry_id = EXCLUDED.entry_id RETURNING entry_id', TG_TABLE_SCHEMA
      ) INTO reserved_id USING NEW.firm_id, NEW.company_id, NEW.reference, NEW.id;
      IF reserved_id IS NULL THEN
        RAISE EXCEPTION 'journal reference is already reserved' USING ERRCODE = '23505',
          CONSTRAINT = 'company_journal_local_reference';
      END IF;
      RETURN NEW;
    END;
    $function$;
    REVOKE ALL ON FUNCTION ledgerops_local_reserve_journal_reference() FROM PUBLIC;
    CREATE TRIGGER company_journal_local_reference_reservation
      AFTER INSERT OR UPDATE OF reference ON company_journal_entries
      FOR EACH ROW EXECUTE FUNCTION ledgerops_local_reserve_journal_reference();

    DROP TRIGGER company_journal_entries_state ON company_journal_entries;
    CREATE TRIGGER company_journal_entries_state_insert_delete
      BEFORE INSERT OR DELETE ON company_journal_entries
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_journal_guard();
    CREATE TRIGGER company_journal_entries_state_unchanged_date
      BEFORE UPDATE ON company_journal_entries
      FOR EACH ROW WHEN (OLD.entry_date IS NOT DISTINCT FROM NEW.entry_date
        AND OLD.period_key IS NOT DISTINCT FROM NEW.period_key)
      EXECUTE FUNCTION ledgerops_company_ledger_journal_guard();

    CREATE FUNCTION ledgerops_local_journal_date_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE old_status text; new_status text;
    BEGIN
      IF OLD.status <> 'draft' OR NEW.status <> 'draft' THEN
        RAISE EXCEPTION 'only draft journal dates can be changed' USING ERRCODE = '23514';
      END IF;
      IF NEW.id IS DISTINCT FROM OLD.id OR NEW.entry_kind IS DISTINCT FROM OLD.entry_kind
        OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
        OR NEW.reversal_of_entry_id IS DISTINCT FROM OLD.reversal_of_entry_id
        OR NEW.adjustment_of_entry_id IS DISTINCT FROM OLD.adjustment_of_entry_id THEN
        RAISE EXCEPTION 'journal identity and classification are immutable' USING ERRCODE = '23514';
      END IF;
      IF NEW.deleted_by IS NOT NULL OR NEW.deleted_at IS NOT NULL OR NEW.deleted_reason IS NOT NULL
        OR NEW.posted_by IS NOT NULL OR NEW.posted_at IS NOT NULL THEN
        RAISE EXCEPTION 'draft journal has invalid terminal metadata' USING ERRCODE = '23514';
      END IF;
      PERFORM 1 FROM company_accounting_periods
        WHERE firm_id = OLD.firm_id AND company_id = OLD.company_id
          AND period_key IN (OLD.period_key, NEW.period_key)
        ORDER BY period_key FOR UPDATE;
      SELECT status INTO old_status FROM company_accounting_periods
        WHERE firm_id = OLD.firm_id AND company_id = OLD.company_id AND period_key = OLD.period_key;
      SELECT status INTO new_status FROM company_accounting_periods
        WHERE firm_id = OLD.firm_id AND company_id = OLD.company_id AND period_key = NEW.period_key
          AND NEW.entry_date BETWEEN period_start AND period_end;
      IF old_status IS DISTINCT FROM 'open' OR new_status IS DISTINCT FROM 'open' THEN
        RAISE EXCEPTION 'both accounting periods must be open' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_journal_entries_state_changed_date
      BEFORE UPDATE ON company_journal_entries
      FOR EACH ROW WHEN (OLD.entry_date IS DISTINCT FROM NEW.entry_date
        OR OLD.period_key IS DISTINCT FROM NEW.period_key)
      EXECUTE FUNCTION ledgerops_local_journal_date_guard();
  `,
}
