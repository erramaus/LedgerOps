import type { Migration } from '../migrations.js'

export const companyLedgerMigration: Migration = {
  version: 9,
  name: 'company_ledger',
  up: `
    CREATE TABLE company_ledger_settings (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      currency char(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
      accounting_basis text NOT NULL DEFAULT 'accrual' CHECK (accounting_basis = 'accrual'),
      fiscal_year_start_month smallint NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      created_by uuid NOT NULL,
      updated_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (firm_id, company_id),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, created_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, updated_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT
    );

    CREATE TABLE company_ledger_accounts (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      id uuid NOT NULL,
      code text NOT NULL CHECK (length(btrim(code)) BETWEEN 1 AND 40),
      normalized_code text GENERATED ALWAYS AS (lower(btrim(code))) STORED,
      name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
      account_class text NOT NULL CHECK (account_class IN ('asset','liability','equity','income','cogs','expense','other_income','other_expense')),
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      created_by uuid NOT NULL,
      updated_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (firm_id, company_id, id),
      UNIQUE (firm_id, company_id, normalized_code),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, created_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, updated_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT
    );
    CREATE INDEX company_ledger_accounts_active
      ON company_ledger_accounts(firm_id, company_id, normalized_code) WHERE status = 'active';

    CREATE TABLE company_accounting_periods (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      period_key text NOT NULL CHECK (period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
      period_start date NOT NULL,
      period_end date NOT NULL,
      status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','locked')),
      transition_reason text,
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      opened_at timestamptz NOT NULL DEFAULT now(),
      closed_at timestamptz,
      locked_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NOT NULL,
      PRIMARY KEY (firm_id, company_id, period_key),
      UNIQUE (firm_id, company_id, period_start),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, updated_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      CHECK (period_start = date_trunc('month', period_start)::date),
      CHECK (period_end = (period_start + interval '1 month - 1 day')::date),
      CHECK (period_key = to_char(period_start, 'YYYY-MM')),
      CHECK ((status = 'open' AND closed_at IS NULL AND locked_at IS NULL)
          OR (status = 'closed' AND closed_at IS NOT NULL AND locked_at IS NULL)
          OR (status = 'locked' AND locked_at IS NOT NULL))
    );
    CREATE INDEX company_accounting_periods_status
      ON company_accounting_periods(firm_id, company_id, status, period_start);

    CREATE TABLE company_journal_entries (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      id uuid NOT NULL,
      period_key text NOT NULL,
      entry_date date NOT NULL,
      memo text NOT NULL CHECK (length(btrim(memo)) BETWEEN 1 AND 2000),
      entry_kind text NOT NULL CHECK (entry_kind IN ('manual','opening','reversal','adjustment')),
      status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','deleted')),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      reversal_of_entry_id uuid,
      adjustment_of_entry_id uuid,
      adjustment_reason text,
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      posted_by uuid,
      posted_at timestamptz,
      deleted_by uuid,
      deleted_at timestamptz,
      deleted_reason text,
      opening_evidence_fingerprint char(64)
        CHECK (opening_evidence_fingerprint IS NULL OR opening_evidence_fingerprint ~ '^[0-9a-f]{64}$'),
      opening_approved_by uuid,
      opening_approved_at timestamptz,
      PRIMARY KEY (firm_id, company_id, id),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, company_id, period_key)
        REFERENCES company_accounting_periods(firm_id, company_id, period_key) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, created_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, updated_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, posted_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, deleted_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, opening_approved_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, company_id, reversal_of_entry_id)
        REFERENCES company_journal_entries(firm_id, company_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, company_id, adjustment_of_entry_id)
        REFERENCES company_journal_entries(firm_id, company_id, id) ON DELETE RESTRICT,
      CHECK (period_key = to_char(entry_date, 'YYYY-MM')),
      CHECK (NOT (reversal_of_entry_id IS NOT NULL AND adjustment_of_entry_id IS NOT NULL)),
      CHECK ((entry_kind = 'reversal') = (reversal_of_entry_id IS NOT NULL)),
      CHECK ((entry_kind = 'adjustment') = (adjustment_of_entry_id IS NOT NULL)),
      CHECK (entry_kind <> 'adjustment'
          OR (adjustment_reason IS NOT NULL AND length(btrim(adjustment_reason)) BETWEEN 1 AND 2000)),
      CHECK ((status = 'draft' AND posted_at IS NULL AND posted_by IS NULL AND deleted_at IS NULL AND deleted_by IS NULL AND deleted_reason IS NULL)
          OR (status = 'posted' AND posted_at IS NOT NULL AND posted_by IS NOT NULL AND deleted_at IS NULL AND deleted_by IS NULL AND deleted_reason IS NULL)
          OR (status = 'deleted' AND posted_at IS NULL AND posted_by IS NULL AND deleted_at IS NOT NULL AND deleted_by IS NOT NULL
              AND deleted_reason IS NOT NULL AND length(btrim(deleted_reason)) BETWEEN 1 AND 2000))
    );
    CREATE UNIQUE INDEX company_journal_one_opening_entry
      ON company_journal_entries(firm_id, company_id) WHERE entry_kind = 'opening' AND status <> 'deleted';
    CREATE UNIQUE INDEX company_journal_one_reversal
      ON company_journal_entries(firm_id, company_id, reversal_of_entry_id)
      WHERE reversal_of_entry_id IS NOT NULL AND status <> 'deleted';
    CREATE INDEX company_journal_by_date ON company_journal_entries(firm_id, company_id, entry_date, id);
    CREATE INDEX company_journal_by_period
      ON company_journal_entries(firm_id, company_id, period_key, status, entry_date);

    CREATE TABLE company_journal_lines (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      entry_id uuid NOT NULL,
      line_id uuid NOT NULL,
      line_number integer NOT NULL CHECK (line_number > 0),
      account_id uuid NOT NULL,
      debit_cents bigint NOT NULL CHECK (debit_cents BETWEEN 0 AND 100000000000),
      credit_cents bigint NOT NULL CHECK (credit_cents BETWEEN 0 AND 100000000000),
      memo text NOT NULL DEFAULT '' CHECK (length(memo) <= 1000),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (firm_id, company_id, entry_id, line_id),
      UNIQUE (firm_id, company_id, entry_id, line_number),
      FOREIGN KEY (firm_id, company_id, entry_id)
        REFERENCES company_journal_entries(firm_id, company_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, company_id, account_id)
        REFERENCES company_ledger_accounts(firm_id, company_id, id) ON DELETE RESTRICT,
      CHECK ((debit_cents > 0 AND credit_cents = 0) OR (credit_cents > 0 AND debit_cents = 0))
    );
    CREATE INDEX company_journal_lines_by_account
      ON company_journal_lines(firm_id, company_id, account_id, entry_id);

    CREATE TABLE company_transaction_references (
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      id uuid NOT NULL,
      entry_id uuid NOT NULL,
      source text NOT NULL CHECK (source IN ('internal','quickbooks-sandbox','quickbooks-production')),
      source_record_id text NOT NULL CHECK (length(btrim(source_record_id)) BETWEEN 1 AND 300),
      source_version text NOT NULL CHECK (length(btrim(source_version)) BETWEEN 1 AND 200),
      source_realm_id text,
      source_entity_type text NOT NULL DEFAULT 'transaction'
        CHECK (length(btrim(source_entity_type)) BETWEEN 1 AND 80),
      retrieved_at timestamptz NOT NULL DEFAULT now(),
      source_fingerprint char(64) CHECK (source_fingerprint IS NULL OR source_fingerprint ~ '^[0-9a-f]{64}$'),
      version integer NOT NULL DEFAULT 1 CHECK (version = 1),
      created_by uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (firm_id, company_id, id),
      FOREIGN KEY (firm_id, company_id, entry_id)
        REFERENCES company_journal_entries(firm_id, company_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, created_by) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      CHECK ((source = 'internal' AND source_realm_id IS NULL)
          OR (source <> 'internal' AND source_realm_id IS NOT NULL
              AND length(btrim(source_realm_id)) BETWEEN 1 AND 200))
    );
    CREATE INDEX company_transaction_references_entry
      ON company_transaction_references(firm_id, company_id, entry_id);
    CREATE UNIQUE INDEX company_transaction_references_internal_snapshot
      ON company_transaction_references(firm_id, company_id, source_entity_type, source_record_id, source_version)
      WHERE source = 'internal';
    CREATE UNIQUE INDEX company_transaction_references_provider_snapshot
      ON company_transaction_references(firm_id, company_id, source, source_realm_id, source_entity_type, source_record_id, source_version)
      WHERE source <> 'internal';

    CREATE TABLE company_ledger_audit (
      id uuid PRIMARY KEY,
      firm_id uuid NOT NULL,
      company_id uuid NOT NULL,
      record_type text NOT NULL CHECK (record_type IN ('settings','account','period','journal-entry','transaction-reference')),
      record_id text NOT NULL CHECK (length(btrim(record_id)) BETWEEN 1 AND 300),
      actor_id uuid NOT NULL,
      action text NOT NULL CHECK (length(btrim(action)) BETWEEN 1 AND 80),
      transaction_id bigint NOT NULL DEFAULT txid_current(),
      previous_version integer,
      resulting_version integer NOT NULL CHECK (resulting_version > 0),
      details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
      FOREIGN KEY (firm_id, actor_id) REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
      CHECK ((previous_version IS NULL AND resulting_version = 1)
          OR (previous_version > 0 AND resulting_version = previous_version + 1)),
      UNIQUE (firm_id, company_id, record_type, record_id, resulting_version)
    );
    CREATE INDEX company_ledger_audit_history
      ON company_ledger_audit(firm_id, company_id, record_type, record_id, resulting_version);

    CREATE FUNCTION ledgerops_company_ledger_active_company_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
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
      SELECT archived INTO archived_company FROM firm_clients
        WHERE firm_id = firm AND id = company FOR SHARE;
      IF archived_company IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'company ledger writes require an active company' USING ERRCODE = '23514';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_ledger_settings_active_company
      BEFORE INSERT OR UPDATE OR DELETE ON company_ledger_settings
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_active_company_guard();
    CREATE TRIGGER company_ledger_accounts_active_company
      BEFORE INSERT OR UPDATE OR DELETE ON company_ledger_accounts
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_active_company_guard();
    CREATE TRIGGER company_accounting_periods_active_company
      BEFORE INSERT OR UPDATE OR DELETE ON company_accounting_periods
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_active_company_guard();
    CREATE TRIGGER company_journal_entries_active_company
      BEFORE INSERT OR UPDATE OR DELETE ON company_journal_entries
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_active_company_guard();
    CREATE TRIGGER company_journal_lines_active_company
      BEFORE INSERT OR UPDATE OR DELETE ON company_journal_lines
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_active_company_guard();
    CREATE TRIGGER company_transaction_references_active_company
      BEFORE INSERT OR UPDATE OR DELETE ON company_transaction_references
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_active_company_guard();
    CREATE TRIGGER company_ledger_audit_active_company
      BEFORE INSERT ON company_ledger_audit
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_active_company_guard();

    CREATE FUNCTION ledgerops_company_ledger_actor_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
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
      IF TG_TABLE_NAME = 'company_ledger_settings' OR TG_TABLE_NAME = 'company_ledger_accounts'
        OR TG_TABLE_NAME = 'company_accounting_periods' OR TG_TABLE_NAME = 'company_journal_entries' THEN
        actor := NEW.updated_by;
      ELSIF TG_TABLE_NAME = 'company_transaction_references' THEN
        actor := NEW.created_by;
      ELSE
        actor := NEW.actor_id;
      END IF;
      SELECT role,status INTO member_role,member_status FROM firm_memberships
        WHERE firm_id = firm AND user_id = actor FOR SHARE;
      IF member_status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'company ledger writes require an active firm member' USING ERRCODE = '42501';
      END IF;
      IF member_role = 'bookkeeper' THEN
        SELECT status INTO grant_status FROM client_memberships
          WHERE firm_id = firm AND client_id = company AND user_id = actor FOR SHARE;
        IF grant_status IS DISTINCT FROM 'active' THEN
          RAISE EXCEPTION 'bookkeeper ledger writes require an active company grant' USING ERRCODE = '42501';
        END IF;
      ELSIF member_role <> 'owner' THEN
        RAISE EXCEPTION 'read-only members cannot write to the company ledger' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_ledger_settings_actor
      BEFORE INSERT OR UPDATE ON company_ledger_settings
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_actor_guard();
    CREATE TRIGGER company_ledger_accounts_actor
      BEFORE INSERT OR UPDATE ON company_ledger_accounts
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_actor_guard();
    CREATE TRIGGER company_accounting_periods_actor
      BEFORE INSERT OR UPDATE ON company_accounting_periods
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_actor_guard();
    CREATE TRIGGER company_journal_entries_actor
      BEFORE INSERT OR UPDATE ON company_journal_entries
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_actor_guard();
    CREATE TRIGGER company_transaction_references_actor
      BEFORE INSERT ON company_transaction_references
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_actor_guard();
    CREATE TRIGGER company_ledger_audit_actor
      BEFORE INSERT ON company_ledger_audit
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_actor_guard();

    CREATE FUNCTION ledgerops_company_ledger_audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $function$
    BEGIN
      RAISE EXCEPTION 'company ledger audit is append-only' USING ERRCODE = '55000';
    END;
    $function$;
    CREATE TRIGGER company_ledger_audit_append_only
      BEFORE UPDATE OR DELETE ON company_ledger_audit
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();
    CREATE TRIGGER company_ledger_audit_truncate_guard
      BEFORE TRUNCATE ON company_ledger_audit
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_audit_immutable();

    CREATE FUNCTION ledgerops_company_ledger_validate_audit() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE
      record_exists boolean := false;
      expected_version integer;
      expected_actor uuid;
    BEGIN
      CASE NEW.record_type
        WHEN 'settings' THEN
          SELECT version,updated_by INTO expected_version,expected_actor FROM company_ledger_settings
            WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND company_id::text = NEW.record_id;
        WHEN 'account' THEN
          SELECT version,updated_by INTO expected_version,expected_actor FROM company_ledger_accounts
            WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND id::text = NEW.record_id;
        WHEN 'period' THEN
          SELECT version,updated_by INTO expected_version,expected_actor FROM company_accounting_periods
            WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND period_key = NEW.record_id;
        WHEN 'journal-entry' THEN
          SELECT version,updated_by INTO expected_version,expected_actor FROM company_journal_entries
            WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND id::text = NEW.record_id;
        WHEN 'transaction-reference' THEN
          SELECT version,created_by INTO expected_version,expected_actor FROM company_transaction_references
            WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND id::text = NEW.record_id;
      END CASE;
      record_exists := FOUND;
      IF NOT record_exists OR expected_version <> NEW.resulting_version
        OR expected_actor IS DISTINCT FROM NEW.actor_id
        OR NEW.transaction_id <> txid_current() THEN
        RAISE EXCEPTION 'company ledger audit does not match a current scoped record version' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_ledger_audit_record_guard
      BEFORE INSERT ON company_ledger_audit
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_validate_audit();

    CREATE FUNCTION ledgerops_company_ledger_require_audit() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE
      firm uuid;
      company uuid;
      record_key text;
      record_kind text;
      current_version integer;
    BEGIN
      IF TG_OP = 'DELETE' AND TG_TABLE_NAME <> 'company_journal_lines' THEN
        RAISE EXCEPTION 'company ledger records cannot be deleted' USING ERRCODE = '55000';
      END IF;
      firm := CASE WHEN TG_OP = 'DELETE' THEN OLD.firm_id ELSE NEW.firm_id END;
      company := CASE WHEN TG_OP = 'DELETE' THEN OLD.company_id ELSE NEW.company_id END;
      IF TG_TABLE_NAME = 'company_ledger_settings' THEN
        record_kind := 'settings'; record_key := company::text; current_version := NEW.version;
      ELSIF TG_TABLE_NAME = 'company_ledger_accounts' THEN
        record_kind := 'account'; record_key := NEW.id::text; current_version := NEW.version;
      ELSIF TG_TABLE_NAME = 'company_accounting_periods' THEN
        record_kind := 'period'; record_key := NEW.period_key; current_version := NEW.version;
      ELSIF TG_TABLE_NAME = 'company_journal_entries' THEN
        record_kind := 'journal-entry'; record_key := NEW.id::text; current_version := NEW.version;
      ELSIF TG_TABLE_NAME = 'company_transaction_references' THEN
        record_kind := 'transaction-reference'; record_key := NEW.id::text; current_version := NEW.version;
      ELSIF TG_TABLE_NAME = 'company_journal_lines' THEN
        record_kind := 'journal-entry';
        record_key := CASE WHEN TG_OP = 'DELETE' THEN OLD.entry_id::text ELSE NEW.entry_id::text END;
        SELECT version INTO current_version FROM company_journal_entries
          WHERE firm_id = firm AND company_id = company
            AND id = CASE WHEN TG_OP = 'DELETE' THEN OLD.entry_id ELSE NEW.entry_id END;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM company_ledger_audit
        WHERE firm_id = firm AND company_id = company AND record_type = record_kind
          AND record_id = record_key AND resulting_version = current_version
          AND transaction_id = txid_current()
      ) THEN
        RAISE EXCEPTION 'company ledger mutation requires an atomic audit row' USING ERRCODE = '23514';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END;
    $function$;

    CREATE FUNCTION ledgerops_company_ledger_version_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'company ledger records cannot be deleted' USING ERRCODE = '55000';
      END IF;
      IF TG_OP = 'INSERT' THEN
        IF NEW.version <> 1 THEN RAISE EXCEPTION 'new company ledger records start at version 1' USING ERRCODE = '23514'; END IF;
        RETURN NEW;
      END IF;
      IF NEW.firm_id IS DISTINCT FROM OLD.firm_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
        OR NEW.version <> OLD.version + 1 THEN
        RAISE EXCEPTION 'company ledger ownership is immutable and updates require the next version' USING ERRCODE = '23514';
      END IF;
      NEW.updated_at := now();
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_ledger_settings_version BEFORE INSERT OR UPDATE OR DELETE ON company_ledger_settings
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_version_guard();
    CREATE TRIGGER company_ledger_accounts_version BEFORE INSERT OR UPDATE OR DELETE ON company_ledger_accounts
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_version_guard();
    CREATE TRIGGER company_accounting_periods_version BEFORE INSERT OR UPDATE OR DELETE ON company_accounting_periods
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_version_guard();
    CREATE TRIGGER company_journal_entries_version BEFORE INSERT OR UPDATE OR DELETE ON company_journal_entries
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_version_guard();

    CREATE FUNCTION ledgerops_company_ledger_settings_identity() RETURNS trigger LANGUAGE plpgsql AS $function$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        IF NEW.created_by IS DISTINCT FROM NEW.updated_by THEN
          RAISE EXCEPTION 'settings creator and initial actor must match' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'settings creation history is immutable' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_ledger_settings_identity BEFORE INSERT OR UPDATE ON company_ledger_settings
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_settings_identity();

    CREATE FUNCTION ledgerops_company_ledger_account_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        IF NEW.created_by IS DISTINCT FROM NEW.updated_by THEN
          RAISE EXCEPTION 'account creator and initial actor must match' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.id IS DISTINCT FROM OLD.id OR NEW.created_by IS DISTINCT FROM OLD.created_by
        OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'account identity and creation history are immutable' USING ERRCODE = '23514';
      END IF;
      IF (NEW.code IS DISTINCT FROM OLD.code OR NEW.account_class IS DISTINCT FROM OLD.account_class)
        AND EXISTS (
          SELECT 1 FROM company_journal_lines l
          JOIN company_journal_entries j
            ON j.firm_id = l.firm_id AND j.company_id = l.company_id AND j.id = l.entry_id
          WHERE l.firm_id = OLD.firm_id AND l.company_id = OLD.company_id
            AND l.account_id = OLD.id AND j.status = 'posted'
        ) THEN
        RAISE EXCEPTION 'used account code and class cannot change after posting' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_ledger_accounts_identity
      BEFORE INSERT OR UPDATE ON company_ledger_accounts
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_account_guard();

    CREATE FUNCTION ledgerops_company_ledger_period_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE member_role text;
    BEGIN
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'accounting periods cannot be deleted' USING ERRCODE = '55000'; END IF;
      IF TG_OP = 'INSERT' THEN RETURN NEW; END IF;
      IF NEW.period_key IS DISTINCT FROM OLD.period_key OR NEW.period_start IS DISTINCT FROM OLD.period_start
        OR NEW.period_end IS DISTINCT FROM OLD.period_end OR NEW.opened_at IS DISTINCT FROM OLD.opened_at THEN
        RAISE EXCEPTION 'accounting period identity is immutable' USING ERRCODE = '23514';
      END IF;
      IF OLD.status = 'locked' THEN
        RAISE EXCEPTION 'locked accounting periods are immutable' USING ERRCODE = '55000';
      END IF;
      IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF NEW.status = 'closed' AND OLD.status = 'open' THEN
          IF EXISTS (SELECT 1 FROM company_journal_entries
            WHERE firm_id = OLD.firm_id AND company_id = OLD.company_id AND period_key = OLD.period_key AND status = 'draft') THEN
            RAISE EXCEPTION 'period cannot close while draft journals remain' USING ERRCODE = '23514';
          END IF;
          IF length(btrim(coalesce(NEW.transition_reason, ''))) = 0 THEN
            RAISE EXCEPTION 'period close requires a reason' USING ERRCODE = '23514';
          END IF;
          NEW.closed_at := now();
        ELSIF NEW.status = 'open' AND OLD.status = 'closed' THEN
          IF length(btrim(coalesce(NEW.transition_reason, ''))) = 0 THEN
            RAISE EXCEPTION 'period reopening requires a reason' USING ERRCODE = '23514';
          END IF;
          SELECT role INTO member_role FROM firm_memberships
            WHERE firm_id = NEW.firm_id AND user_id = NEW.updated_by AND status = 'active' FOR SHARE;
          IF member_role IS DISTINCT FROM 'owner' THEN
            RAISE EXCEPTION 'only an active owner may reopen a closed period' USING ERRCODE = '42501';
          END IF;
          NEW.closed_at := NULL;
        ELSIF NEW.status = 'locked' AND OLD.status IN ('open','closed') THEN
          IF length(btrim(coalesce(NEW.transition_reason, ''))) = 0 THEN
            RAISE EXCEPTION 'period locking requires a reason' USING ERRCODE = '23514';
          END IF;
          NEW.locked_at := now();
        ELSE
          RAISE EXCEPTION 'invalid accounting period state transition' USING ERRCODE = '23514';
        END IF;
      ELSE
        RAISE EXCEPTION 'accounting period updates must change period state' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_accounting_periods_state BEFORE UPDATE OR DELETE ON company_accounting_periods
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_period_guard();

    CREATE FUNCTION ledgerops_company_ledger_journal_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE
      period_status text;
      total_debits numeric;
      total_credits numeric;
      line_count integer;
      target_status text;
      reverse_matches boolean;
      approval_role text;
      approval_status text;
    BEGIN
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'journal entries cannot be deleted; mark drafts deleted' USING ERRCODE = '55000'; END IF;
      IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'journals must be created as drafts' USING ERRCODE = '23514'; END IF;
        IF NEW.created_by IS DISTINCT FROM NEW.updated_by THEN
          RAISE EXCEPTION 'journal creator and initial actor must match' USING ERRCODE = '23514';
        END IF;
        SELECT status INTO period_status FROM company_accounting_periods
          WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND period_key = NEW.period_key FOR UPDATE;
        IF period_status IS DISTINCT FROM 'open' THEN
          RAISE EXCEPTION 'journals can only be created in open periods' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      IF OLD.status IN ('posted','deleted') THEN
        RAISE EXCEPTION 'posted and deleted journals are immutable' USING ERRCODE = '55000';
      END IF;
      IF NEW.id IS DISTINCT FROM OLD.id OR NEW.entry_date IS DISTINCT FROM OLD.entry_date
        OR NEW.period_key IS DISTINCT FROM OLD.period_key OR NEW.entry_kind IS DISTINCT FROM OLD.entry_kind
        OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
        OR NEW.reversal_of_entry_id IS DISTINCT FROM OLD.reversal_of_entry_id
        OR NEW.adjustment_of_entry_id IS DISTINCT FROM OLD.adjustment_of_entry_id THEN
        RAISE EXCEPTION 'journal identity and classification are immutable' USING ERRCODE = '23514';
      END IF;
      IF NEW.status = 'deleted' THEN
        IF length(btrim(coalesce(NEW.deleted_reason, ''))) = 0 OR NEW.deleted_by IS NULL
          OR NEW.deleted_by IS DISTINCT FROM NEW.updated_by THEN
          RAISE EXCEPTION 'draft deletion requires an actor and reason' USING ERRCODE = '23514';
        END IF;
        NEW.deleted_at := now();
        RETURN NEW;
      END IF;
      IF NEW.status = 'draft' THEN
        IF NEW.deleted_by IS NOT NULL OR NEW.deleted_at IS NOT NULL OR NEW.deleted_reason IS NOT NULL
          OR NEW.posted_by IS NOT NULL OR NEW.posted_at IS NOT NULL THEN
          RAISE EXCEPTION 'draft journal has invalid terminal metadata' USING ERRCODE = '23514';
        END IF;
        SELECT status INTO period_status FROM company_accounting_periods
          WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND period_key = NEW.period_key FOR UPDATE;
        IF period_status IS DISTINCT FROM 'open' THEN
          RAISE EXCEPTION 'draft journals can only be edited in open periods' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.status <> 'posted' OR NEW.posted_by IS NULL THEN
        RAISE EXCEPTION 'invalid journal state transition' USING ERRCODE = '23514';
      END IF;
      IF NEW.posted_by IS DISTINCT FROM NEW.updated_by THEN
        RAISE EXCEPTION 'posting actor must match the journal update actor' USING ERRCODE = '23514';
      END IF;
      SELECT status INTO period_status FROM company_accounting_periods
        WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND period_key = NEW.period_key FOR UPDATE;
      IF period_status IS DISTINCT FROM 'open' THEN
        RAISE EXCEPTION 'journals can only be posted in open periods' USING ERRCODE = '23514';
      END IF;
      PERFORM 1 FROM company_ledger_accounts a
        JOIN company_journal_lines l ON l.firm_id = a.firm_id AND l.company_id = a.company_id AND l.account_id = a.id
        WHERE l.firm_id = NEW.firm_id AND l.company_id = NEW.company_id AND l.entry_id = NEW.id
        ORDER BY a.id FOR SHARE OF a;
      IF EXISTS (
        SELECT 1 FROM company_journal_lines l JOIN company_ledger_accounts a
          ON a.firm_id = l.firm_id AND a.company_id = l.company_id AND a.id = l.account_id
        WHERE l.firm_id = NEW.firm_id AND l.company_id = NEW.company_id AND l.entry_id = NEW.id
          AND a.status <> 'active'
      ) THEN RAISE EXCEPTION 'journal uses an inactive account' USING ERRCODE = '23514'; END IF;
      SELECT count(*)::int, coalesce(sum(debit_cents::numeric),0), coalesce(sum(credit_cents::numeric),0)
        INTO line_count, total_debits, total_credits FROM company_journal_lines
        WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND entry_id = NEW.id;
      IF line_count < 2 OR total_debits <= 0 OR total_debits <> total_credits
        OR total_debits > 100000000000::numeric THEN
        RAISE EXCEPTION 'journal must contain balanced lines within the approved maximum total' USING ERRCODE = '23514';
      END IF;
      IF NEW.entry_kind = 'reversal' THEN
        SELECT status INTO target_status FROM company_journal_entries
          WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND id = NEW.reversal_of_entry_id FOR UPDATE;
        IF target_status IS DISTINCT FROM 'posted' THEN
          RAISE EXCEPTION 'only a posted same-company journal may be reversed' USING ERRCODE = '23514';
        END IF;
        SELECT NOT EXISTS (
          SELECT account_id, sum(debit_cents::numeric), sum(credit_cents::numeric)
            FROM company_journal_lines WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND entry_id = NEW.reversal_of_entry_id GROUP BY account_id
          EXCEPT
          SELECT account_id, sum(credit_cents::numeric), sum(debit_cents::numeric)
            FROM company_journal_lines WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND entry_id = NEW.id GROUP BY account_id
        ) AND NOT EXISTS (
          SELECT account_id, sum(credit_cents::numeric), sum(debit_cents::numeric)
            FROM company_journal_lines WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND entry_id = NEW.id GROUP BY account_id
          EXCEPT
          SELECT account_id, sum(debit_cents::numeric), sum(credit_cents::numeric)
            FROM company_journal_lines WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id
              AND entry_id = NEW.reversal_of_entry_id GROUP BY account_id
        ) INTO reverse_matches;
        IF NOT reverse_matches THEN RAISE EXCEPTION 'reversal must exactly invert the original journal by account' USING ERRCODE = '23514'; END IF;
      ELSIF NEW.entry_kind = 'adjustment' THEN
        SELECT status INTO target_status FROM company_journal_entries
          WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND id = NEW.adjustment_of_entry_id FOR SHARE;
        IF target_status IS DISTINCT FROM 'posted' THEN
          RAISE EXCEPTION 'adjustments must reference a posted same-company journal' USING ERRCODE = '23514';
        END IF;
      ELSIF NEW.entry_kind = 'opening' THEN
        IF NEW.opening_evidence_fingerprint IS NULL OR NEW.opening_approved_by IS NULL OR NEW.opening_approved_at IS NULL THEN
          RAISE EXCEPTION 'opening journals require a source evidence fingerprint and owner approval' USING ERRCODE = '23514';
        END IF;
        SELECT role,status INTO approval_role,approval_status FROM firm_memberships
          WHERE firm_id = NEW.firm_id AND user_id = NEW.opening_approved_by FOR SHARE;
        IF approval_role IS DISTINCT FROM 'owner' OR approval_status IS DISTINCT FROM 'active'
          OR NEW.posted_by IS DISTINCT FROM NEW.opening_approved_by THEN
          RAISE EXCEPTION 'opening journals require posting by an active approving owner' USING ERRCODE = '42501';
        END IF;
      END IF;
      NEW.posted_at := now();
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_journal_entries_state BEFORE INSERT OR UPDATE OR DELETE ON company_journal_entries
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_journal_guard();

    CREATE FUNCTION ledgerops_company_ledger_line_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE parent_status text;
    BEGIN
      IF TG_OP = 'DELETE' THEN
        SELECT status INTO parent_status FROM company_journal_entries
          WHERE firm_id = OLD.firm_id AND company_id = OLD.company_id AND id = OLD.entry_id FOR UPDATE;
        IF parent_status IS DISTINCT FROM 'draft' THEN
          RAISE EXCEPTION 'lines can only be removed from draft journals' USING ERRCODE = '55000';
        END IF;
        RETURN OLD;
      END IF;
      IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'journal lines are replaced as draft-only delete and insert operations' USING ERRCODE = '23514'; END IF;
      SELECT status INTO parent_status FROM company_journal_entries
        WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND id = NEW.entry_id FOR UPDATE;
      IF parent_status IS DISTINCT FROM 'draft' THEN
        RAISE EXCEPTION 'lines can only be added to draft journals' USING ERRCODE = '55000';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_journal_lines_state BEFORE INSERT OR UPDATE OR DELETE ON company_journal_lines
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_line_guard();

    CREATE FUNCTION ledgerops_company_ledger_reference_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE parent_status text;
    BEGIN
      IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'transaction references are immutable' USING ERRCODE = '55000'; END IF;
      SELECT status INTO parent_status FROM company_journal_entries
        WHERE firm_id = NEW.firm_id AND company_id = NEW.company_id AND id = NEW.entry_id FOR SHARE;
      IF parent_status IS DISTINCT FROM 'posted' THEN
        RAISE EXCEPTION 'external references may only attach to posted journals' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER company_transaction_references_state BEFORE INSERT OR UPDATE OR DELETE ON company_transaction_references
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_reference_guard();

    CREATE FUNCTION ledgerops_company_ledger_reject_truncate() RETURNS trigger LANGUAGE plpgsql AS $function$
    BEGIN
      RAISE EXCEPTION 'company ledger records cannot be truncated' USING ERRCODE = '55000';
    END;
    $function$;
    CREATE TRIGGER company_ledger_settings_truncate_guard BEFORE TRUNCATE ON company_ledger_settings
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_reject_truncate();
    CREATE TRIGGER company_ledger_accounts_truncate_guard BEFORE TRUNCATE ON company_ledger_accounts
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_reject_truncate();
    CREATE TRIGGER company_accounting_periods_truncate_guard BEFORE TRUNCATE ON company_accounting_periods
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_reject_truncate();
    CREATE TRIGGER company_journal_entries_truncate_guard BEFORE TRUNCATE ON company_journal_entries
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_reject_truncate();
    CREATE TRIGGER company_journal_lines_truncate_guard BEFORE TRUNCATE ON company_journal_lines
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_reject_truncate();
    CREATE TRIGGER company_transaction_references_truncate_guard BEFORE TRUNCATE ON company_transaction_references
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_company_ledger_reject_truncate();

    CREATE CONSTRAINT TRIGGER company_ledger_settings_audit_required
      AFTER INSERT OR UPDATE OR DELETE ON company_ledger_settings DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_require_audit();
    CREATE CONSTRAINT TRIGGER company_ledger_accounts_audit_required
      AFTER INSERT OR UPDATE OR DELETE ON company_ledger_accounts DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_require_audit();
    CREATE CONSTRAINT TRIGGER company_accounting_periods_audit_required
      AFTER INSERT OR UPDATE OR DELETE ON company_accounting_periods DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_require_audit();
    CREATE CONSTRAINT TRIGGER company_journal_entries_audit_required
      AFTER INSERT OR UPDATE OR DELETE ON company_journal_entries DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_require_audit();
    CREATE CONSTRAINT TRIGGER company_journal_lines_audit_required
      AFTER INSERT OR UPDATE OR DELETE ON company_journal_lines DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_require_audit();
    CREATE CONSTRAINT TRIGGER company_transaction_references_audit_required
      AFTER INSERT OR UPDATE OR DELETE ON company_transaction_references DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ledgerops_company_ledger_require_audit();
  `,
}
