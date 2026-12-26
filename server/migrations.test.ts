import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { initialStoreSchemaMigration } from './migrations/001_initial_store_schema.js'
import { isExpectedReviewDecisionTrigger, reviewDecisionsMigration } from './migrations/002_review_decisions.js'
import { assertMigrationsCurrent, assertMigrationExecutionPolicy, migrationChecksum, migrations, runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const decision = decideFromEnvironment()
const skipReason = decision.ok ? undefined : `PostgreSQL migration tests skipped: ${decision.reason}`
const activeSchemas = new Set<{ schema: IsolatedSchema; pools: pg.Pool[] }>()

async function openIsolatedDatabase() {
  if (!decision.ok) throw new Error('Migration integration tests require a safe test database.')
  const schema = await createIsolatedSchema(decision.url)
  const pools: pg.Pool[] = []
  const connect = () => {
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    pools.push(pool)
    return pool
  }
  const database = { schema, pools, connect }
  activeSchemas.add(database)
  return database
}

afterEach(async () => {
  for (const database of activeSchemas) {
    for (const pool of database.pools) await pool.end()
    await database.schema.cleanup()
    activeSchemas.delete(database)
  }
})

describe.skipIf(!decision.ok)('PostgreSQL versioned migrations', () => {
  // A readiness probe must not create even the migration ledger.
  it('keeps production readiness checks read-only when migration history is absent', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()

    await expect(assertMigrationsCurrent(pool)).rejects.toThrow(/migrations are not installed/)
    expect(await database.schema.ownTables()).toEqual([])
  })

  it('creates the baseline schema on an empty schema and is idempotent', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()

    expect(await runMigrations(pool)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(await runMigrations(pool)).toEqual([])
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
    expect(await database.schema.ownTables()).toEqual([
      'automation_rule_activity',
      'automation_rule_seeds',
      'automation_rules',
      'client_document_activity',
      'client_documents',
      'client_memberships',
      'client_request_activity',
      'client_request_documents',
      'client_request_messages',
      'client_requests',
      'company_accounting_periods',
      'company_journal_entries',
      'company_journal_lines',
      'company_ledger_accounts',
      'company_ledger_audit',
      'company_ledger_settings',
      'company_transaction_references',
      'demo_entries',
      'demo_journals',
      'demo_payment_books',
      'demo_workpapers',
      'firm_client_requests',
      'firm_clients',
      'firm_memberships',
      'firm_request_activity',
      'firm_request_documents',
      'firm_request_message_documents',
      'firm_request_messages',
      'firm_review_decision_audit',
      'firm_review_decisions',
      'firm_users',
      'firms',
      'ledgerops_context_keys',
      'ledgerops_schema_migrations',
      'month_end_records',
      'reconciliation_records',
      'review_decisions',
    ])
  })

  it('upgrades migrations 001 and 002 to 003 without changing existing records', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    expect(await runMigrations(pool, migrations.slice(0, 2))).toEqual([1, 2])
    await pool.query(`INSERT INTO demo_entries (id, client_id, status, version, created_at, data)
      VALUES ('before-003', 'abc-plumbing', 'posted', 1, now(), '{"id":"before-003"}')`)
    expect(await runMigrations(pool, migrations.slice(0, 3))).toEqual([3])
    expect((await pool.query("SELECT id FROM demo_entries WHERE id = 'before-003'")).rows).toEqual([{ id: 'before-003' }])
    await expect(assertMigrationsCurrent(pool, migrations.slice(0, 3))).resolves.toBeUndefined()
  })

  it('accepts PostgreSQL trigger catalog metadata and its canonical DELETE OR UPDATE definition', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await pool.query(reviewDecisionsMigration.up)
    const result = await pool.query<{ definition: string; trigger_type: number }>(
      `SELECT pg_get_triggerdef(t.oid) AS definition, t.tgtype AS trigger_type
       FROM pg_catalog.pg_trigger t
       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema() AND c.relname = 'review_decisions'
         AND t.tgname = 'review_decisions_append_only'`,
    )
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0].definition).toContain('BEFORE DELETE OR UPDATE')
    expect(result.rows[0].trigger_type).toBe(27)
    expect(await runMigrations(pool)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  })

  it.each([
    ['missing DELETE', `DROP TRIGGER review_decisions_append_only ON review_decisions;
      CREATE TRIGGER review_decisions_append_only BEFORE UPDATE ON review_decisions
      FOR EACH ROW EXECUTE FUNCTION ledgerops_reject_review_decision_mutation()`],
    ['AFTER timing', `DROP TRIGGER review_decisions_append_only ON review_decisions;
      CREATE TRIGGER review_decisions_append_only AFTER UPDATE OR DELETE ON review_decisions
      FOR EACH ROW EXECUTE FUNCTION ledgerops_reject_review_decision_mutation()`],
    ['statement level', `DROP TRIGGER review_decisions_append_only ON review_decisions;
      CREATE TRIGGER review_decisions_append_only BEFORE UPDATE OR DELETE ON review_decisions
      FOR EACH STATEMENT EXECUTE FUNCTION ledgerops_reject_review_decision_mutation()`],
    ['conditional trigger', `DROP TRIGGER review_decisions_append_only ON review_decisions;
      CREATE TRIGGER review_decisions_append_only BEFORE UPDATE OR DELETE ON review_decisions
      FOR EACH ROW WHEN (false) EXECUTE FUNCTION ledgerops_reject_review_decision_mutation()`],
    ['column-specific UPDATE', `DROP TRIGGER review_decisions_append_only ON review_decisions;
      CREATE TRIGGER review_decisions_append_only BEFORE UPDATE OF status OR DELETE ON review_decisions
      FOR EACH ROW EXECUTE FUNCTION ledgerops_reject_review_decision_mutation()`],
    ['wrong function', `CREATE FUNCTION other_review_guard() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RETURN OLD; END; $$;
      DROP TRIGGER review_decisions_append_only ON review_decisions;
      CREATE TRIGGER review_decisions_append_only BEFORE UPDATE OR DELETE ON review_decisions
      FOR EACH ROW EXECUTE FUNCTION other_review_guard()`],
    ['disabled trigger', 'ALTER TABLE review_decisions DISABLE TRIGGER review_decisions_append_only'],
    ['missing truncate guard', 'DROP TRIGGER review_decisions_truncate_guard ON review_decisions'],
    ['disabled truncate guard', 'ALTER TABLE review_decisions DISABLE TRIGGER review_decisions_truncate_guard'],
    ['modified guard function', `CREATE OR REPLACE FUNCTION ledgerops_reject_review_decision_mutation()
      RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF false THEN RAISE EXCEPTION 'review_decisions is append-only'; END IF; RETURN OLD; END; $$`],
  ])('rejects a pre-existing review decision schema with %s', async (_label, mutation) => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await pool.query(reviewDecisionsMigration.up)
    await pool.query(mutation)

    await expect(runMigrations(pool)).rejects.toThrow(/Review decision (append-only trigger|truncate guard)/)
    expect(await database.schema.ownTables()).toEqual(['review_decisions'])
  })

  it('diagnoses a SQL failure with its migration and SQLSTATE, then rolls back', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    const brokenMigration = [{ version: 1, name: 'broken_sql', up: 'SELECT FROM' }]

    await expect(runMigrations(pool, brokenMigration, { diagnostic: true })).rejects.toMatchObject({
      migrationNumber: 1,
      step: 'execute_migration_sql',
      postgresCode: '42601',
    })
    expect(await database.schema.ownTables()).toEqual([])
  })

  it('rolls back successful diagnostic migration execution without creating tables', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()

    await expect(runMigrations(pool, migrations, { diagnostic: true })).resolves.toEqual([])
    expect(await database.schema.ownTables()).toEqual([])
  })

  it('detects an altered checksum for an already-applied migration without changing the schema', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await runMigrations(pool)
    const changed = [{ ...initialStoreSchemaMigration, up: `${initialStoreSchemaMigration.up}\n-- changed` }]

    await expect(runMigrations(pool, changed)).rejects.toThrow(/does not match its recorded checksum/)
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
  })

  it('detects an altered checksum for migration 002 without changing its schema', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await runMigrations(pool)
    const changed = migrations.map((migration) => migration.version === 2 ? { ...migration, up: `${migration.up}\n-- changed` } : migration)

    await expect(runMigrations(pool, changed)).rejects.toThrow(/Applied migration 2 .* does not match its recorded checksum/)
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
    expect(await database.schema.ownTables()).toContain('review_decisions')
  })

  it('serializes concurrent migration processes using the database advisory lock', async () => {
    const database = await openIsolatedDatabase()
    const first = database.connect()
    const second = database.connect()

    const results = await Promise.all([runMigrations(first), runMigrations(second)])
    expect(results.flat().sort((left, right) => left - right)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    await expect(assertMigrationsCurrent(first)).resolves.toBeUndefined()
  })

  it('adopts compatible legacy tables and preserves records', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await pool.query(initialStoreSchemaMigration.up)
    await pool.query(
      `INSERT INTO demo_entries (id, client_id, status, version, created_at, data)
       VALUES ('legacy-entry', 'legacy-client', 'posted', 4, '2026-01-02T00:00:00Z', '{"id":"legacy-entry","version":4}')`,
    )

    expect(await runMigrations(pool)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    const adopted = await pool.query('SELECT id, version, data FROM demo_entries WHERE id = $1', ['legacy-entry'])
    expect(adopted.rows[0]).toMatchObject({ id: 'legacy-entry', version: 4, data: { id: 'legacy-entry', version: 4 } })
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
  })

  it('applies migrations 008–012 to a populated 001–007 schema without changing existing records or checksums', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    expect(await runMigrations(pool, migrations.slice(0, 7))).toEqual([1, 2, 3, 4, 5, 6, 7])
    const firmId = 'c110c2ae-e411-48ad-bbc5-8e95106f8787'
    const userId = 'a6f7b672-34d5-4c0c-8a7b-9ea1f4790f4e'
    const companyId = '80aa24dd-e495-4919-8ef2-a55946f53a1a'
    await pool.query('INSERT INTO firms(id,name,account_type) VALUES($1,$2,$3)', [firmId, 'Fictional legacy firm', 'bookkeeper'])
    await pool.query('INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3)', [userId, 'https://issuer.example', 'migration-008-fixture'])
    await pool.query("INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active')", [firmId, userId])
    await pool.query('INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3)', [companyId, firmId, 'Fictional legacy company'])
    await pool.query("INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')", [firmId, companyId, userId])
    await pool.query(
      `INSERT INTO review_decisions
       (id,source,client_id,finding_id,fingerprint,finding_type,issue,description,priority,status,reason,created_at,version)
       VALUES($1,'demo','abc-plumbing','migration-008-existing','legacy-fingerprint','other','Existing note','Fictional pre-existing decision','Low','reviewing',NULL,now(),1)`,
      ['f55a8e1c-6e8d-4c01-967a-d919b17e95d8'],
    )
    const beforeRows = await pool.query('SELECT * FROM review_decisions ORDER BY id')
    const beforeFirm = await pool.query('SELECT * FROM firms WHERE id=$1', [firmId])
    const beforeMemberships = await pool.query('SELECT * FROM firm_memberships WHERE firm_id=$1', [firmId])
    const beforeChecksums = await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')

    expect(await runMigrations(pool)).toEqual([8, 9, 10, 11, 12])
    expect((await pool.query('SELECT * FROM review_decisions ORDER BY id')).rows).toEqual(beforeRows.rows)
    expect((await pool.query('SELECT * FROM firms WHERE id=$1', [firmId])).rows).toEqual(beforeFirm.rows)
    expect((await pool.query('SELECT * FROM firm_memberships WHERE firm_id=$1', [firmId])).rows).toEqual(beforeMemberships.rows)
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version<=7 ORDER BY version')).rows).toEqual(beforeChecksums.rows)
    expect(await database.schema.ownTables()).toContain('firm_review_decisions')
    expect(await database.schema.ownTables()).toContain('firm_review_decision_audit')
    expect((await pool.query('SELECT count(*)::int AS count FROM firm_review_decisions')).rows[0].count).toBe(0)
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
  })

  it('applies migrations 009–012 to an existing 001–008 schema without changing prior migration checksums', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    expect(await runMigrations(pool, migrations.slice(0, 8))).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    const before = await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')

    expect(await runMigrations(pool)).toEqual([9, 10, 11, 12])
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version<=8 ORDER BY version')).rows).toEqual(before.rows)
    expect(await database.schema.ownTables()).toEqual(expect.arrayContaining([
      'company_ledger_settings',
      'company_ledger_accounts',
      'company_accounting_periods',
      'company_journal_entries',
      'company_journal_lines',
      'company_transaction_references',
      'company_ledger_audit',
    ]))
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
  })

  it('locks posting with a validated database constraint while preserving prior migration checksums', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await runMigrations(pool, migrations.slice(0, 9))
    const before = await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')

    expect(await runMigrations(pool)).toEqual([10, 11, 12])
    const postingConstraint = (await pool.query(
      `SELECT constraint_record.convalidated,
              pg_get_constraintdef(constraint_record.oid) AS definition
       FROM pg_constraint constraint_record
       JOIN pg_class table_relation ON table_relation.oid = constraint_record.conrelid
       JOIN pg_namespace table_schema ON table_schema.oid = table_relation.relnamespace
       WHERE constraint_record.conname = 'company_journal_posting_disabled'
         AND table_schema.nspname = current_schema()`,
    )).rows[0]
    expect(postingConstraint.convalidated).toBe(true)
    expect(postingConstraint.definition).toContain("status <> 'posted'")
    expect((await pool.query(
      'SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version<=9 ORDER BY version',
    )).rows).toEqual(before.rows)
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
  })

  it('uses pinned security-definer functions for privilege-safe authorization row locks', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await runMigrations(pool, migrations.slice(0, 10))
    expect(await runMigrations(pool)).toEqual([11, 12])
    const guards = await pool.query<{ proname: string; prosecdef: boolean; proconfig: string[] | null }>(
      `SELECT p.proname, p.prosecdef, p.proconfig
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = current_schema()
         AND p.proname IN (
           'ledgerops_company_ledger_active_company_guard',
           'ledgerops_company_ledger_actor_guard'
         )
       ORDER BY p.proname`,
    )
    expect(guards.rows).toHaveLength(2)
    for (const guard of guards.rows) {
      expect(guard.prosecdef).toBe(true)
      expect(guard.proconfig).toContain('search_path=pg_catalog')
    }
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
  })

  it('forces tenant RLS policies on every ledger table and preserves migrations 001–011', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await runMigrations(pool, migrations.slice(0, 11))
    const before = await pool.query(
      'SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version',
    )

    expect(await runMigrations(pool)).toEqual([12])
    const rowSecurity = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relation.relrowsecurity, relation.relforcerowsecurity
       FROM pg_class relation
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = current_schema()
         AND relation.relname = ANY($1::text[])`,
      [[
        'company_ledger_settings',
        'company_ledger_accounts',
        'company_accounting_periods',
        'company_journal_entries',
        'company_journal_lines',
        'company_transaction_references',
        'company_ledger_audit',
      ]],
    )
    expect(rowSecurity.rows).toHaveLength(7)
    expect(rowSecurity.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true)
    const policies = await pool.query<{ tablename: string; policyname: string; qual: string; with_check: string | null }>(
      `SELECT tablename, policyname, qual, with_check
       FROM pg_policies
       WHERE schemaname = current_schema()
         AND (
           tablename LIKE 'company_ledger_%'
           OR tablename IN (
             'company_accounting_periods',
             'company_journal_entries',
             'company_journal_lines',
             'company_transaction_references'
           )
         )`,
    )
    expect(policies.rows).toHaveLength(14)
    expect(policies.rows.every((policy) => policy.qual.includes('ledgerops_company_scope_allowed'))).toBe(true)
    expect(policies.rows.filter((policy) => policy.policyname === 'company_ledger_tenant_write')
      .every((policy) => policy.with_check?.includes('ledgerops_company_scope_allowed'))).toBe(true)
    expect((await pool.query(
      'SELECT ledgerops_context_key_configured() AS configured',
    )).rows[0].configured).toBe(false)
    expect((await pool.query(
      'SELECT version,name,checksum FROM ledgerops_schema_migrations WHERE version<=11 ORDER BY version',
    )).rows).toEqual(before.rows)
    await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined()
  })

  it('rolls back migration 009 on a conflicting pre-existing relation without changing migrations 001–008', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await runMigrations(pool, migrations.slice(0, 8))
    await pool.query('CREATE TABLE company_ledger_accounts (keep_me text NOT NULL)')
    await pool.query("INSERT INTO company_ledger_accounts VALUES ('fictional pre-existing relation')")
    const before = await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')

    await expect(runMigrations(pool)).rejects.toThrow()
    expect((await pool.query('SELECT * FROM company_ledger_accounts')).rows).toEqual([{ keep_me: 'fictional pre-existing relation' }])
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows).toEqual(before.rows)
    expect((await pool.query("SELECT to_regclass('company_ledger_audit') AS relation")).rows[0].relation).toBeNull()
  })

  it('rolls back migration 008 on a conflicting pre-existing relation without recording or changing migrations 001–007', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    expect(await runMigrations(pool, migrations.slice(0, 7))).toEqual([1, 2, 3, 4, 5, 6, 7])
    await pool.query('CREATE TABLE firm_review_decisions (keep_me text NOT NULL)')
    await pool.query("INSERT INTO firm_review_decisions VALUES ('fictional pre-existing relation')")
    const beforeChecksums = await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')

    await expect(runMigrations(pool)).rejects.toThrow()
    expect((await pool.query('SELECT * FROM firm_review_decisions')).rows).toEqual([{ keep_me: 'fictional pre-existing relation' }])
    expect((await pool.query("SELECT to_regclass('firm_review_decision_audit') AS relation")).rows[0].relation).toBeNull()
    expect((await pool.query('SELECT version,name,checksum FROM ledgerops_schema_migrations ORDER BY version')).rows).toEqual(beforeChecksums.rows)
  })

  it('rejects an incompatible existing table without altering it or recording the baseline', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await pool.query('CREATE TABLE demo_entries (id text PRIMARY KEY)')
    await pool.query(`INSERT INTO demo_entries (id) VALUES ('keep-me')`)

    await expect(runMigrations(pool)).rejects.toThrow(/Existing PostgreSQL schema is incompatible with migration 001/)
    const table = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'demo_entries' ORDER BY ordinal_position`,
    )
    expect(table.rows.map((row) => row.column_name)).toEqual(['id'])
    await expect(pool.query('SELECT id FROM demo_entries')).resolves.toMatchObject({ rows: [{ id: 'keep-me' }] })
    const tracking = await pool.query(`SELECT to_regclass(format('%I.%I', current_schema()::text, 'ledgerops_schema_migrations'::text))::text AS relation_name`)
    expect(tracking.rows[0]?.relation_name).toBeNull()
  })

  it('rejects a compatible-looking table with a missing required index without adding it', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await pool.query(initialStoreSchemaMigration.up.replace(
      'CREATE INDEX IF NOT EXISTS demo_entries_client ON demo_entries (client_id, created_at);',
      '',
    ))

    await expect(runMigrations(pool)).rejects.toThrow(/missing the expected index "demo_entries_client"/)
    const index = await pool.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = current_schema() AND tablename = 'demo_entries' AND indexname = 'demo_entries_client'`,
    )
    expect(index.rows).toEqual([])
    const tracking = await pool.query(`SELECT to_regclass(format('%I.%I', current_schema()::text, 'ledgerops_schema_migrations'::text))::text AS relation_name`)
    expect(tracking.rows[0]?.relation_name).toBeNull()
  })

  it('rejects an incompatible migration tracking table without changing it', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await pool.query('CREATE TABLE ledgerops_schema_migrations (version text PRIMARY KEY)')

    await expect(runMigrations(pool)).rejects.toThrow(/ledgerops_schema_migrations table has an incompatible schema/)
    const columns = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'ledgerops_schema_migrations' ORDER BY ordinal_position`,
    )
    expect(columns.rows.map((row) => row.column_name)).toEqual(['version'])
  })

  it('rejects an incompatible pre-existing review decision table without altering it', async () => {
    const database = await openIsolatedDatabase()
    const pool = database.connect()
    await pool.query('CREATE TABLE review_decisions (id text PRIMARY KEY)')
    await pool.query(`INSERT INTO review_decisions (id) VALUES ('keep-me')`)

    await expect(runMigrations(pool)).rejects.toThrow(/review_decisions table has an incompatible schema/)
    await expect(pool.query('SELECT id FROM review_decisions')).resolves.toMatchObject({ rows: [{ id: 'keep-me' }] })
    const columns = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'review_decisions' ORDER BY ordinal_position`,
    )
    expect(columns.rows.map((row) => row.column_name)).toEqual(['id'])
    const tracking = await pool.query(`SELECT to_regclass(format('%I.%I', current_schema()::text, 'ledgerops_schema_migrations'::text))::text AS relation_name`)
    expect(tracking.rows[0]?.relation_name).toBeNull()
  })
})

describe('review decision trigger validation', () => {
  const valid = {
    trigger_type: 27,
    enabled: 'O',
    function_schema: 'test_schema',
    function_name: 'ledgerops_reject_review_decision_mutation',
    unconditional: true,
    all_columns: true,
    argument_count: 0,
    internal: false,
  }

  it('accepts PostgreSQL catalog flags for both append-only and truncate guards', () => {
    expect(isExpectedReviewDecisionTrigger(valid, 'test_schema', 27)).toBe(true)
    expect(isExpectedReviewDecisionTrigger({ ...valid, trigger_type: 34 }, 'test_schema', 34)).toBe(true)
  })

  it.each([
    ['missing trigger', undefined],
    ['missing DELETE', { ...valid, trigger_type: 19 }],
    ['AFTER trigger', { ...valid, trigger_type: 25 }],
    ['statement trigger', { ...valid, trigger_type: 26 }],
    ['disabled trigger', { ...valid, enabled: 'D' }],
    ['other function schema', { ...valid, function_schema: 'other' }],
    ['other function', { ...valid, function_name: 'other' }],
    ['conditional trigger', { ...valid, unconditional: false }],
    ['column-specific trigger', { ...valid, all_columns: false }],
    ['trigger arguments', { ...valid, argument_count: 1 }],
    ['internal trigger', { ...valid, internal: true }],
  ])('rejects %s', (_label, trigger) => {
    expect(isExpectedReviewDecisionTrigger(trigger, 'test_schema', 27)).toBe(false)
  })

  it('preserves the released migration 002 checksum', () => {
    expect(migrationChecksum(reviewDecisionsMigration)).toBe('7904dc33481e7c6ee2adb00c507c233a68fd30844d69166a5d54abd87d1c5e26')
  })
})

describe('production migration execution policy', () => {
  it('requires both explicit production approvals', () => {
    expect(() => assertMigrationExecutionPolicy(true, [], {})).toThrow(/require both --approve-production/)
    expect(() => assertMigrationExecutionPolicy(true, ['--approve-production'], {})).toThrow(/require both --approve-production/)
    expect(() => assertMigrationExecutionPolicy(true, [], { LEDGEROPS_PRODUCTION_MIGRATIONS_APPROVED: 'true' })).toThrow(/require both --approve-production/)
    expect(() => assertMigrationExecutionPolicy(true, ['--approve-production'], { LEDGEROPS_PRODUCTION_MIGRATIONS_APPROVED: 'true' })).not.toThrow()
  })

  it('does not require production approval for explicit non-production migration commands', () => {
    expect(() => assertMigrationExecutionPolicy(false, [], {})).not.toThrow()
  })
})

if (!decision.ok) console.info(skipReason)
