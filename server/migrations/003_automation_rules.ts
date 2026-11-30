import type { PoolClient } from 'pg'
import type { Migration } from '../migrations.js'

async function validateAutomationSchema(client: PoolClient) {
  const result = await client.query<{ name: string; kind: string }>(
    `SELECT c.relname AS name, c.relkind AS kind
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])`,
    [['automation_rule_seeds', 'automation_rules', 'automation_rule_activity']],
  )
  if (result.rows.length === 0) return
  if (result.rows.length !== 3 || result.rows.some((row) => row.kind !== 'r')) {
    throw new Error('Existing automation schema is incompatible with migration 003.')
  }
  const columns = await client.query<{ table_name: string; column_name: string; udt_name: string; is_nullable: string }>(
    `SELECT table_name, column_name, udt_name, is_nullable FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`,
    [['automation_rule_seeds', 'automation_rules', 'automation_rule_activity']],
  )
  const actual = columns.rows.map((row) => `${row.table_name}:${row.column_name}:${row.udt_name}:${row.is_nullable}`)
  const expected = [
    'automation_rule_activity:id:uuid:NO', 'automation_rule_activity:source:text:NO',
    'automation_rule_activity:client_id:text:NO', 'automation_rule_activity:rule_id:uuid:YES',
    'automation_rule_activity:version:int4:YES', 'automation_rule_activity:kind:text:NO',
    'automation_rule_activity:snapshot:jsonb:YES', 'automation_rule_activity:summary:text:NO',
    'automation_rule_activity:detail:text:YES', 'automation_rule_activity:reference_id:text:YES',
    'automation_rule_activity:actor_id:text:YES',
    'automation_rule_activity:actor_label:text:YES', 'automation_rule_activity:created_at:timestamptz:NO',
    'automation_rule_seeds:client_id:text:NO',
    'automation_rules:id:uuid:NO', 'automation_rules:source:text:NO', 'automation_rules:client_id:text:NO',
    'automation_rules:enabled:bool:NO', 'automation_rules:priority:int4:NO',
    'automation_rules:version:int4:NO', 'automation_rules:data:jsonb:NO',
    'automation_rules:created_at:timestamptz:NO', 'automation_rules:updated_at:timestamptz:NO',
  ]
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Existing automation schema has incompatible columns.')
  const guards = await client.query<{ name: string; trigger_type: number; enabled: string; expected_schema: boolean; function_name: string; unconditional: boolean; all_columns: boolean; argument_count: number; internal: boolean }>(
    `SELECT t.tgname AS name, t.tgtype AS trigger_type, t.tgenabled AS enabled,
            p.proname AS function_name, pn.nspname = current_schema() AS expected_schema,
            t.tgqual IS NULL AS unconditional, t.tgattr = ''::pg_catalog.int2vector AS all_columns,
            t.tgnargs AS argument_count, t.tgisinternal AS internal
     FROM pg_catalog.pg_trigger t
     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
     JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
     WHERE n.nspname = current_schema() AND c.relname = 'automation_rule_activity'
       AND t.tgname IN ('automation_activity_append_only', 'automation_activity_truncate_guard')`,
  )
  for (const [name, type] of [['automation_activity_append_only', 27], ['automation_activity_truncate_guard', 34]] as const) {
    const guard = guards.rows.find((row) => row.name === name)
    if (!guard || guard.trigger_type !== type || guard.enabled !== 'O' || !guard.unconditional || !guard.all_columns
      || guard.function_name !== 'ledgerops_reject_automation_activity_mutation' || !guard.expected_schema
      || guard.argument_count !== 0 || guard.internal) {
      throw new Error('Automation activity append-only guard is missing or incompatible.')
    }
  }
  const fn = await client.query<{ body: string; language: string }>(
    `SELECT p.prosrc AS body, l.lanname AS language FROM pg_catalog.pg_proc p
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE n.nspname = current_schema() AND p.proname = 'ledgerops_reject_automation_activity_mutation'
       AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype AND p.pronargs = 0`,
  )
  if (fn.rows[0]?.language !== 'plpgsql'
    || !/^\s*BEGIN\s+RAISE\s+EXCEPTION\s+'automation_rule_activity is append-only'\s*;\s*RETURN\s+OLD\s*;\s*END\s*;\s*$/i.test(fn.rows[0].body)) {
    throw new Error('Automation activity append-only function is missing or incompatible.')
  }
}

export const automationRulesMigration: Migration = {
  version: 3,
  name: 'automation_rules',
  up: `
    CREATE TABLE automation_rule_seeds (client_id text PRIMARY KEY);
    CREATE TABLE automation_rules (
      id uuid PRIMARY KEY,
      source text NOT NULL CHECK (source IN ('demo', 'quickbooks')),
      client_id text NOT NULL,
      enabled boolean NOT NULL,
      priority integer NOT NULL CHECK (priority > 0),
      version integer NOT NULL CHECK (version > 0),
      data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX automation_rules_scope ON automation_rules (source, client_id, priority);
    CREATE TABLE automation_rule_activity (
      id uuid PRIMARY KEY,
      source text NOT NULL CHECK (source IN ('demo', 'quickbooks')),
      client_id text NOT NULL,
      rule_id uuid,
      version integer CHECK (version > 0),
      kind text NOT NULL CHECK (kind IN ('rule-created', 'rule-updated', 'rule-enabled', 'rule-disabled', 'rule-deleted',
        'suggestion-generated', 'suggestion-accepted', 'suggestion-rejected', 'recurring-confirmed', 'recurring-dismissed')),
      snapshot jsonb,
      summary text NOT NULL,
      detail text,
      reference_id text,
      actor_id text,
      actor_label text,
      created_at timestamptz NOT NULL DEFAULT now(),
      CHECK ((kind IN ('rule-created', 'rule-updated', 'rule-enabled', 'rule-disabled', 'rule-deleted')
        AND rule_id IS NOT NULL AND version IS NOT NULL AND snapshot IS NOT NULL)
        OR (kind IN ('suggestion-generated', 'suggestion-accepted', 'suggestion-rejected', 'recurring-confirmed', 'recurring-dismissed')
        AND rule_id IS NULL AND version IS NULL AND snapshot IS NULL)),
      UNIQUE (rule_id, version)
    );
    CREATE INDEX automation_rule_activity_scope ON automation_rule_activity (source, client_id, created_at);
    CREATE UNIQUE INDEX automation_rule_activity_reference ON automation_rule_activity (source, client_id, kind, reference_id)
      WHERE reference_id IS NOT NULL AND rule_id IS NULL;
    CREATE FUNCTION ledgerops_reject_automation_activity_mutation() RETURNS trigger
    LANGUAGE plpgsql AS $function$
    BEGIN
      RAISE EXCEPTION 'automation_rule_activity is append-only';
      RETURN OLD;
    END;
    $function$;
    CREATE TRIGGER automation_activity_append_only BEFORE UPDATE OR DELETE ON automation_rule_activity
      FOR EACH ROW EXECUTE FUNCTION ledgerops_reject_automation_activity_mutation();
    CREATE TRIGGER automation_activity_truncate_guard BEFORE TRUNCATE ON automation_rule_activity
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_reject_automation_activity_mutation();
  `,
  validate: validateAutomationSchema,
}
