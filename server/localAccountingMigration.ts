import type { Migration } from './migrations.js'

// Applied only by the isolated local accounting launcher, never by the normal migration registry.
export const localAccountingMigration: Migration = {
  version: 13,
  name: 'local_account_management',
  up: `
    ALTER TABLE company_ledger_accounts
      ADD COLUMN description text NOT NULL DEFAULT '' CHECK (length(description) <= 1000);
    CREATE UNIQUE INDEX company_ledger_accounts_local_name
      ON company_ledger_accounts(firm_id, company_id, lower(btrim(name)));

    CREATE TABLE ledgerops_local_system_accounts (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      account_id uuid NOT NULL,
      PRIMARY KEY (firm_id, company_id, account_id),
      FOREIGN KEY (firm_id, company_id, account_id)
        REFERENCES company_ledger_accounts(firm_id, company_id, id) ON DELETE RESTRICT
    );
    ALTER TABLE ledgerops_local_system_accounts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ledgerops_local_system_accounts FORCE ROW LEVEL SECURITY;
    CREATE POLICY local_system_account_read ON ledgerops_local_system_accounts FOR SELECT
      USING (ledgerops_company_scope_allowed(firm_id, company_id, false));

    CREATE FUNCTION ledgerops_local_account_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    BEGIN
      IF (NEW.code IS DISTINCT FROM OLD.code OR NEW.account_class IS DISTINCT FROM OLD.account_class
          OR NEW.status IS DISTINCT FROM OLD.status)
        AND (
          EXISTS (SELECT 1 FROM ledgerops_local_system_accounts
            WHERE firm_id = OLD.firm_id AND company_id = OLD.company_id AND account_id = OLD.id)
          OR EXISTS (SELECT 1 FROM company_journal_lines
            WHERE firm_id = OLD.firm_id AND company_id = OLD.company_id AND account_id = OLD.id)
        ) THEN
        RAISE EXCEPTION 'system or journal-referenced accounts cannot change number, type, or status'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER ledgerops_local_account_guard
      BEFORE UPDATE ON company_ledger_accounts
      FOR EACH ROW EXECUTE FUNCTION ledgerops_local_account_guard();
  `,
}
