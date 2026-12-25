import type { Migration } from '../migrations.js'

export const companyLedgerRowSecurityMigration: Migration = {
  version: 12,
  name: 'company_ledger_row_security',
  up: `
    CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

    CREATE TABLE ledgerops_context_keys (
      key_id smallint PRIMARY KEY CHECK (key_id = 1),
      key_value bytea NOT NULL CHECK (octet_length(key_value) >= 32),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    REVOKE ALL ON ledgerops_context_keys FROM PUBLIC;

    DO $ledgerops_migration$
    DECLARE
      schema_name text := current_schema();
      crypto_schema text;
      ddl text;
    BEGIN
      SELECT namespace.nspname INTO STRICT crypto_schema
      FROM pg_extension extension
      JOIN pg_namespace namespace ON namespace.oid = extension.extnamespace
      WHERE extension.extname = 'pgcrypto';

      ddl := $function$
        CREATE FUNCTION __LEDGER_SCHEMA__.ledgerops_company_context_claims()
        RETURNS jsonb
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog
        AS $body$
        DECLARE
          context_schema constant text := __LEDGER_SCHEMA_LITERAL__;
          token text;
          encoded_payload text;
          signature_hex text;
          payload bytea;
          secret bytea;
          expected bytea;
          supplied bytea;
          difference integer := 0;
          claims jsonb;
          issued_at bigint;
          expires_at bigint;
          separator_position integer;
          byte_index integer;
        BEGIN
          token := current_setting('ledgerops.company_context', true);
          IF token IS NULL OR length(token) > 4096 THEN RETURN NULL; END IF;
          separator_position := strpos(token, '.');
          IF separator_position < 2 OR separator_position >= length(token) THEN RETURN NULL; END IF;
          encoded_payload := translate(substr(token, 1, separator_position - 1), '-_', '+/');
          signature_hex := substr(token, separator_position + 1);
          IF signature_hex !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
          encoded_payload := encoded_payload || repeat('=', (4 - length(encoded_payload) % 4) % 4);
          payload := decode(encoded_payload, 'base64');
          claims := convert_from(payload, 'UTF8')::jsonb;
          IF jsonb_typeof(claims) <> 'object'
            OR (claims->>'firmId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR (claims->>'companyId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR (claims->>'userId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR jsonb_typeof(claims->'issuer') IS DISTINCT FROM 'string'
            OR jsonb_typeof(claims->'subject') IS DISTINCT FROM 'string'
            OR jsonb_typeof(claims->'issuedAt') IS DISTINCT FROM 'number'
            OR jsonb_typeof(claims->'expiresAt') IS DISTINCT FROM 'number'
            OR jsonb_typeof(claims->'nonce') IS DISTINCT FROM 'string'
            OR (claims->>'nonce') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR length(claims->>'issuer') NOT BETWEEN 1 AND 2048
            OR length(claims->>'subject') NOT BETWEEN 1 AND 255
            OR (claims->>'issuedAt') !~ '^[0-9]{13}$'
            OR (claims->>'expiresAt') !~ '^[0-9]{13}$' THEN
            RETURN NULL;
          END IF;
          issued_at := (claims->>'issuedAt')::bigint;
          expires_at := (claims->>'expiresAt')::bigint;
          IF issued_at > extract(epoch FROM clock_timestamp()) * 1000 + 5000
            OR expires_at <= extract(epoch FROM clock_timestamp()) * 1000
            OR expires_at <= issued_at OR expires_at - issued_at > 60000 THEN
            RETURN NULL;
          END IF;

          EXECUTE format(
            'SELECT key_value FROM %I.ledgerops_context_keys WHERE key_id = 1',
            context_schema
          ) INTO secret;
          IF secret IS NULL THEN RETURN NULL; END IF;
          expected := __CRYPTO_SCHEMA__.hmac(payload, secret, 'sha256');
          supplied := decode(signature_hex, 'hex');
          IF octet_length(expected) <> 32 OR octet_length(supplied) <> 32 THEN RETURN NULL; END IF;
          FOR byte_index IN 0..31 LOOP
            difference := difference | (get_byte(expected, byte_index) # get_byte(supplied, byte_index));
          END LOOP;
          IF difference <> 0 THEN RETURN NULL; END IF;
          RETURN claims;
        EXCEPTION WHEN OTHERS THEN
          RETURN NULL;
        END;
        $body$;
      $function$;
      ddl := replace(ddl, '__LEDGER_SCHEMA__', quote_ident(schema_name));
      ddl := replace(ddl, '__LEDGER_SCHEMA_LITERAL__', quote_literal(schema_name));
      ddl := replace(ddl, '__CRYPTO_SCHEMA__', quote_ident(crypto_schema));
      EXECUTE ddl;

      ddl := $function$
        CREATE FUNCTION __LEDGER_SCHEMA__.ledgerops_company_scope_allowed(
          requested_firm uuid,
          requested_company uuid,
          require_write boolean
        )
        RETURNS boolean
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog
        AS $body$
        DECLARE
          context_schema constant text := __LEDGER_SCHEMA_LITERAL__;
          claims jsonb;
          member_role text;
          member_status text;
          company_archived boolean;
          company_grant text;
        BEGIN
          claims := __LEDGER_SCHEMA__.ledgerops_company_context_claims();
          IF claims IS NULL
            OR (claims->>'firmId')::uuid <> requested_firm
            OR (claims->>'companyId')::uuid <> requested_company THEN
            RETURN false;
          END IF;

          EXECUTE format(
            'SELECT archived FROM %I.firm_clients WHERE firm_id = $1 AND id = $2 FOR SHARE',
            context_schema
          ) INTO company_archived USING requested_firm, requested_company;
          IF company_archived IS NULL OR (require_write AND company_archived) THEN RETURN false; END IF;

          EXECUTE format(
            'SELECT membership.role, membership.status FROM %I.firm_memberships membership '
            'JOIN %I.firm_users users ON users.id = membership.user_id '
            'WHERE membership.firm_id = $1 AND membership.user_id = $2 '
            'AND users.oidc_issuer = $3 AND users.oidc_subject = $4 '
            'FOR SHARE OF membership, users',
            context_schema, context_schema
          ) INTO member_role, member_status
            USING requested_firm, (claims->>'userId')::uuid, claims->>'issuer', claims->>'subject';
          IF member_status IS DISTINCT FROM 'active'
            OR member_role NOT IN ('owner', 'bookkeeper', 'client_viewer') THEN
            RETURN false;
          END IF;

          EXECUTE format(
            'SELECT status FROM %I.client_memberships '
            'WHERE firm_id = $1 AND client_id = $2 AND user_id = $3 FOR SHARE',
            context_schema
          ) INTO company_grant
            USING requested_firm, requested_company, (claims->>'userId')::uuid;
          IF company_grant IS DISTINCT FROM 'active' THEN RETURN false; END IF;
          IF require_write AND member_role NOT IN ('owner', 'bookkeeper') THEN RETURN false; END IF;
          RETURN true;
        EXCEPTION WHEN OTHERS THEN
          RETURN false;
        END;
        $body$;
      $function$;
      ddl := replace(ddl, '__LEDGER_SCHEMA__', quote_ident(schema_name));
      ddl := replace(ddl, '__LEDGER_SCHEMA_LITERAL__', quote_literal(schema_name));
      EXECUTE ddl;

      ddl := $function$
        CREATE FUNCTION __LEDGER_SCHEMA__.ledgerops_company_actor_context_guard()
        RETURNS trigger
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog
        AS $body$
        DECLARE
          context_schema constant text := __LEDGER_SCHEMA_LITERAL__;
          claims jsonb;
          actor uuid;
          actor_role text;
        BEGIN
          claims := __LEDGER_SCHEMA__.ledgerops_company_context_claims();
          IF claims IS NULL OR (claims->>'firmId')::uuid <> NEW.firm_id
            OR (claims->>'companyId')::uuid <> NEW.company_id THEN
            RAISE EXCEPTION 'company ledger context does not match the row scope' USING ERRCODE = '42501';
          END IF;
          IF TG_TABLE_NAME IN ('company_ledger_settings','company_ledger_accounts',
            'company_accounting_periods','company_journal_entries') THEN
            actor := NEW.updated_by;
          ELSIF TG_TABLE_NAME = 'company_transaction_references' THEN
            actor := NEW.created_by;
          ELSE
            actor := NEW.actor_id;
          END IF;
          IF actor IS DISTINCT FROM (claims->>'userId')::uuid THEN
            RAISE EXCEPTION 'company ledger actor does not match the authenticated context' USING ERRCODE = '42501';
          END IF;
          IF TG_TABLE_NAME = 'company_ledger_settings' AND TG_OP = 'UPDATE' THEN
            EXECUTE format(
              'SELECT role FROM %I.firm_memberships WHERE firm_id = $1 AND user_id = $2 FOR SHARE',
              context_schema
            ) INTO actor_role USING NEW.firm_id, actor;
            IF actor_role IS DISTINCT FROM 'owner' THEN
              RAISE EXCEPTION 'only company owners may change ledger settings' USING ERRCODE = '42501';
            END IF;
          END IF;
          RETURN NEW;
        END;
        $body$;
      $function$;
      ddl := replace(ddl, '__LEDGER_SCHEMA__', quote_ident(schema_name));
      ddl := replace(ddl, '__LEDGER_SCHEMA_LITERAL__', quote_literal(schema_name));
      EXECUTE ddl;

      ddl := $function$
        CREATE FUNCTION __LEDGER_SCHEMA__.ledgerops_context_key_configured()
        RETURNS boolean
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog
        AS $body$
        DECLARE
          context_schema constant text := __LEDGER_SCHEMA_LITERAL__;
          key_length integer;
        BEGIN
          EXECUTE format(
            'SELECT octet_length(key_value) FROM %I.ledgerops_context_keys WHERE key_id = 1',
            context_schema
          ) INTO key_length;
          RETURN coalesce(key_length >= 32, false);
        END;
        $body$;
      $function$;
      ddl := replace(ddl, '__LEDGER_SCHEMA__', quote_ident(schema_name));
      ddl := replace(ddl, '__LEDGER_SCHEMA_LITERAL__', quote_literal(schema_name));
      EXECUTE ddl;
    END;
    $ledgerops_migration$;

    REVOKE ALL ON FUNCTION ledgerops_company_context_claims() FROM PUBLIC;
    REVOKE ALL ON FUNCTION ledgerops_company_scope_allowed(uuid, uuid, boolean) FROM PUBLIC;
    REVOKE ALL ON FUNCTION ledgerops_company_actor_context_guard() FROM PUBLIC;
    REVOKE ALL ON FUNCTION ledgerops_context_key_configured() FROM PUBLIC;

    DO $ledgerops_policies$
    DECLARE
      schema_name text := current_schema();
      ledger_table text;
    BEGIN
      FOREACH ledger_table IN ARRAY ARRAY[
        'company_ledger_settings',
        'company_ledger_accounts',
        'company_accounting_periods',
        'company_journal_entries',
        'company_journal_lines',
        'company_transaction_references',
        'company_ledger_audit'
      ] LOOP
        EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', schema_name, ledger_table);
        EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', schema_name, ledger_table);
        EXECUTE format(
          'CREATE POLICY company_ledger_tenant_read ON %I.%I FOR SELECT '
          'USING (%I.ledgerops_company_scope_allowed(firm_id, company_id, false))',
          schema_name, ledger_table, schema_name
        );
        EXECUTE format(
          'CREATE POLICY company_ledger_tenant_write ON %I.%I FOR ALL '
          'USING (%I.ledgerops_company_scope_allowed(firm_id, company_id, true)) '
          'WITH CHECK (%I.ledgerops_company_scope_allowed(firm_id, company_id, true))',
          schema_name, ledger_table, schema_name, schema_name
        );
      END LOOP;

      CREATE TRIGGER company_ledger_settings_context
        BEFORE INSERT OR UPDATE ON company_ledger_settings
        FOR EACH ROW EXECUTE FUNCTION ledgerops_company_actor_context_guard();
      CREATE TRIGGER company_ledger_accounts_context
        BEFORE INSERT OR UPDATE ON company_ledger_accounts
        FOR EACH ROW EXECUTE FUNCTION ledgerops_company_actor_context_guard();
      CREATE TRIGGER company_accounting_periods_context
        BEFORE INSERT OR UPDATE ON company_accounting_periods
        FOR EACH ROW EXECUTE FUNCTION ledgerops_company_actor_context_guard();
      CREATE TRIGGER company_journal_entries_context
        BEFORE INSERT OR UPDATE ON company_journal_entries
        FOR EACH ROW EXECUTE FUNCTION ledgerops_company_actor_context_guard();
      CREATE TRIGGER company_transaction_references_context
        BEFORE INSERT ON company_transaction_references
        FOR EACH ROW EXECUTE FUNCTION ledgerops_company_actor_context_guard();
      CREATE TRIGGER company_ledger_audit_context
        BEFORE INSERT ON company_ledger_audit
        FOR EACH ROW EXECUTE FUNCTION ledgerops_company_actor_context_guard();
    END;
    $ledgerops_policies$;
  `,
}
