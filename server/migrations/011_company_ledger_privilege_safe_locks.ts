import type { Migration } from '../migrations.js'

export const companyLedgerPrivilegeSafeLocksMigration: Migration = {
  version: 11,
  name: 'company_ledger_privilege_safe_locks',
  up: `
    CREATE OR REPLACE FUNCTION ledgerops_company_ledger_active_company_guard()
    RETURNS trigger
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $function$
    DECLARE
      firm uuid;
      company uuid;
      archived_company boolean;
    BEGIN
      IF TG_OP = 'DELETE' THEN
        firm := OLD.firm_id;
        company := OLD.company_id;
      ELSE
        firm := NEW.firm_id;
        company := NEW.company_id;
      END IF;
      EXECUTE format(
        'SELECT archived FROM %I.firm_clients WHERE firm_id = $1 AND id = $2 FOR SHARE',
        TG_TABLE_SCHEMA
      ) INTO archived_company USING firm, company;
      IF archived_company IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'company ledger writes require an active company' USING ERRCODE = '23514';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END;
    $function$;

    CREATE OR REPLACE FUNCTION ledgerops_company_ledger_actor_guard()
    RETURNS trigger
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $function$
    DECLARE
      actor uuid;
      firm uuid;
      company uuid;
      member_role text;
      member_status text;
      grant_status text;
    BEGIN
      firm := NEW.firm_id;
      company := NEW.company_id;
      IF TG_TABLE_NAME = 'company_ledger_settings'
        OR TG_TABLE_NAME = 'company_ledger_accounts'
        OR TG_TABLE_NAME = 'company_accounting_periods'
        OR TG_TABLE_NAME = 'company_journal_entries' THEN
        actor := NEW.updated_by;
      ELSIF TG_TABLE_NAME = 'company_transaction_references' THEN
        actor := NEW.created_by;
      ELSE
        actor := NEW.actor_id;
      END IF;

      EXECUTE format(
        'SELECT role, status FROM %I.firm_memberships WHERE firm_id = $1 AND user_id = $2 FOR SHARE',
        TG_TABLE_SCHEMA
      ) INTO member_role, member_status USING firm, actor;
      IF member_status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'company ledger writes require an active firm member' USING ERRCODE = '42501';
      END IF;
      IF member_role = 'bookkeeper' THEN
        EXECUTE format(
          'SELECT status FROM %I.client_memberships WHERE firm_id = $1 AND client_id = $2 AND user_id = $3 FOR SHARE',
          TG_TABLE_SCHEMA
        ) INTO grant_status USING firm, company, actor;
        IF grant_status IS DISTINCT FROM 'active' THEN
          RAISE EXCEPTION 'bookkeeper ledger writes require an active company grant' USING ERRCODE = '42501';
        END IF;
      ELSIF member_role <> 'owner' THEN
        RAISE EXCEPTION 'read-only members cannot write to the company ledger' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END;
    $function$;
  `,
}
