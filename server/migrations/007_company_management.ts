import type { Migration } from '../migrations.js'

export const companyManagementMigration: Migration = {
  version: 7,
  name: 'company_management',
  up: `
    ALTER TABLE firms ADD COLUMN account_type text CHECK (account_type IN ('business', 'bookkeeper'));
    ALTER TABLE firm_clients ADD COLUMN archived boolean NOT NULL DEFAULT false;
    ALTER TABLE firm_clients ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);
    CREATE UNIQUE INDEX firm_clients_unique_name ON firm_clients (firm_id, lower(btrim(name)));
    CREATE FUNCTION ledgerops_limit_business_companies() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE kind text;
    BEGIN
      IF TG_OP='UPDATE' AND (NEW.firm_id IS DISTINCT FROM OLD.firm_id OR NEW.id IS DISTINCT FROM OLD.id) THEN
        RAISE EXCEPTION 'Company identity and ownership cannot be changed' USING ERRCODE='23514';
      END IF;
      SELECT account_type INTO kind FROM firms WHERE id=NEW.firm_id FOR UPDATE;
      IF kind = 'business' AND NOT NEW.archived AND EXISTS (
        SELECT 1 FROM firm_clients WHERE firm_id=NEW.firm_id AND NOT archived AND id<>NEW.id
      ) THEN RAISE EXCEPTION 'Business account already has an active company' USING ERRCODE='23514'; END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER firm_clients_business_limit BEFORE INSERT OR UPDATE OF id, firm_id, archived ON firm_clients
      FOR EACH ROW EXECUTE FUNCTION ledgerops_limit_business_companies();
    CREATE FUNCTION ledgerops_check_firm_account_type() RETURNS trigger LANGUAGE plpgsql AS $function$
    BEGIN
      IF OLD.account_type IS NOT NULL AND NEW.account_type IS DISTINCT FROM OLD.account_type THEN
        RAISE EXCEPTION 'Account type cannot be changed' USING ERRCODE='23514';
      END IF;
      IF NEW.account_type='business' AND (SELECT count(*) FROM firm_clients WHERE firm_id=NEW.id AND NOT archived)>1 THEN
        RAISE EXCEPTION 'Business account has multiple active companies' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER firms_account_type_guard BEFORE UPDATE OF account_type ON firms
      FOR EACH ROW EXECUTE FUNCTION ledgerops_check_firm_account_type();
  `,
}
