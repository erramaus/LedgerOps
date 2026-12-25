import type { PoolClient } from 'pg'

export const COMPANY_LEDGER_DATABASE_URL_ENV = 'LEDGEROPS_LEDGER_DATABASE_URL'

export function companyLedgerDatabaseUrl(environment: NodeJS.ProcessEnv = process.env) {
  const value = environment[COMPANY_LEDGER_DATABASE_URL_ENV]?.trim()
  if (!value) {
    throw new Error(`${COMPANY_LEDGER_DATABASE_URL_ENV} must be configured; the general DATABASE_URL is never used for ledger access.`)
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${COMPANY_LEDGER_DATABASE_URL_ENV} must be a PostgreSQL connection URL.`)
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username) {
    throw new Error(`${COMPANY_LEDGER_DATABASE_URL_ENV} must identify a PostgreSQL runtime role and host.`)
  }
  return value
}

export async function assertCompanyLedgerRuntimeRole(
  client: Pick<PoolClient, 'query'>,
  options: { localAccountManagement?: boolean } = {},
) {
  const result = await client.query<{
    is_superuser: boolean
    can_create_roles: boolean
    can_create_databases: boolean
    can_bypass_rls: boolean
    can_create_in_schema: boolean
    owns_protected_objects: boolean
    can_mutate_authorization: boolean
    can_use_unsafe_ledger_privileges: boolean
    has_required_ledger_privileges: boolean
    has_validated_posting_lock: boolean
    safe_guard_count: number
    forced_rls_count: number
    tenant_policy_count: number
    all_ledger_policy_count: number
    actor_context_trigger_count: number
    has_context_key: boolean
    has_context_function_privileges: boolean
  }>(
    `WITH current_namespace AS (
       SELECT oid, nspowner FROM pg_namespace WHERE nspname = current_schema()
     ),
     owned_objects AS (
       SELECT EXISTS (
         SELECT 1
         FROM pg_class relation, current_namespace namespace
         WHERE relation.relnamespace = namespace.oid
           AND relation.relname = ANY(ARRAY[
             'firm_users', 'firm_memberships', 'firm_clients', 'client_memberships',
             'company_ledger_settings', 'company_ledger_accounts',
             'company_accounting_periods', 'company_journal_entries',
             'company_journal_lines', 'company_transaction_references',
             'company_ledger_audit', 'ledgerops_context_keys'
           ])
           AND pg_has_role(current_user, relation.relowner, 'MEMBER')
       ) OR EXISTS (
         SELECT 1 FROM current_namespace namespace
         WHERE pg_has_role(current_user, namespace.nspowner, 'MEMBER')
       ) OR EXISTS (
         SELECT 1 FROM pg_proc procedure, current_namespace namespace
         WHERE procedure.pronamespace = namespace.oid
           AND procedure.proname IN (
             'ledgerops_company_ledger_active_company_guard',
             'ledgerops_company_ledger_actor_guard',
             'ledgerops_company_context_claims',
             'ledgerops_company_scope_allowed',
             'ledgerops_company_actor_context_guard',
             'ledgerops_context_key_configured'
           )
           AND pg_has_role(current_user, procedure.proowner, 'MEMBER')
       ) AS owns_protected_objects
     ),
     privilege_checks AS (
       SELECT
         EXISTS (
           SELECT 1 FROM unnest(ARRAY[
             'firm_users', 'firm_memberships', 'firm_clients', 'client_memberships'
           ]) AS protected(table_name)
           CROSS JOIN unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER']) AS permission(privilege)
           WHERE has_table_privilege(
             current_user,
             to_regclass(format('%I.%I', current_schema(), protected.table_name)),
             permission.privilege
           )
         ) AS can_mutate_authorization,
         EXISTS (
           SELECT 1 FROM unnest(ARRAY[
             'company_ledger_settings', 'company_ledger_accounts',
             'company_accounting_periods', 'company_journal_entries',
             'company_journal_lines', 'company_transaction_references',
             'company_ledger_audit', 'ledgerops_context_keys'
           ]) AS protected(table_name)
           CROSS JOIN LATERAL unnest(
             CASE
               WHEN protected.table_name = 'ledgerops_context_keys'
                 THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER']
               WHEN protected.table_name = 'company_ledger_settings'
                 THEN ARRAY['DELETE', 'TRUNCATE', 'TRIGGER']
               WHEN protected.table_name = 'company_ledger_accounts'
                 THEN CASE WHEN $1::boolean THEN ARRAY['DELETE', 'TRUNCATE', 'TRIGGER']
                           ELSE ARRAY['INSERT', 'DELETE', 'TRUNCATE', 'TRIGGER'] END
               WHEN protected.table_name = 'company_accounting_periods'
                 THEN ARRAY['DELETE', 'TRUNCATE', 'TRIGGER']
               WHEN protected.table_name = 'company_journal_entries'
                 THEN ARRAY['DELETE', 'TRUNCATE', 'TRIGGER']
               WHEN protected.table_name = 'company_journal_lines'
                 THEN ARRAY['UPDATE', 'TRUNCATE', 'TRIGGER']
               WHEN protected.table_name = 'company_transaction_references'
                 THEN ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER']
               ELSE ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER']
             END
           ) AS permission(privilege)
           WHERE has_table_privilege(
             current_user,
             to_regclass(format('%I.%I', current_schema(), protected.table_name)),
             permission.privilege
           )
         ) AS can_use_unsafe_ledger_privileges,
         NOT EXISTS (
           SELECT 1 FROM (VALUES
             ('company_ledger_settings','SELECT'), ('company_ledger_settings','INSERT'), ('company_ledger_settings','UPDATE'),
             ('company_ledger_accounts','SELECT'), ('company_ledger_accounts','UPDATE'),
             ('company_accounting_periods','SELECT'), ('company_accounting_periods','INSERT'), ('company_accounting_periods','UPDATE'),
             ('company_journal_entries','SELECT'), ('company_journal_entries','INSERT'), ('company_journal_entries','UPDATE'),
             ('company_journal_lines','SELECT'), ('company_journal_lines','INSERT'), ('company_journal_lines','DELETE'),
             ('company_transaction_references','SELECT'),
             ('company_ledger_audit','SELECT'), ('company_ledger_audit','INSERT')
           ) AS required(table_name, privilege)
           WHERE NOT has_table_privilege(
             current_user,
             to_regclass(format('%I.%I', current_schema(), required.table_name)),
             required.privilege
           )
         ) AS has_required_ledger_privileges,
         has_function_privilege(
           current_user,
           to_regprocedure(format('%I.ledgerops_company_context_claims()', current_schema())),
           'EXECUTE'
         )
         AND has_function_privilege(
           current_user,
           to_regprocedure(format('%I.ledgerops_company_scope_allowed(uuid,uuid,boolean)', current_schema())),
           'EXECUTE'
         )
         AND has_function_privilege(
           current_user,
           to_regprocedure(format('%I.ledgerops_context_key_configured()', current_schema())),
           'EXECUTE'
         ) AS has_context_function_privileges
     ),
     lock_checks AS (
       SELECT
         EXISTS (
           SELECT 1
           FROM pg_constraint constraint_row
           JOIN pg_class relation ON relation.oid = constraint_row.conrelid
           JOIN current_namespace namespace ON namespace.oid = relation.relnamespace
           WHERE relation.relname = 'company_journal_entries'
             AND constraint_row.conname = 'company_journal_posting_disabled'
             AND constraint_row.contype = 'c'
             AND constraint_row.convalidated
             AND pg_get_constraintdef(constraint_row.oid) LIKE '%status <> ''posted''%'
         ) AS has_validated_posting_lock,
         (
           SELECT count(*)::int
           FROM pg_proc procedure
           JOIN current_namespace namespace ON namespace.oid = procedure.pronamespace
           WHERE procedure.proname IN (
             'ledgerops_company_ledger_active_company_guard',
             'ledgerops_company_ledger_actor_guard',
             'ledgerops_company_context_claims',
             'ledgerops_company_scope_allowed',
             'ledgerops_company_actor_context_guard',
             'ledgerops_context_key_configured'
           )
             AND procedure.prosecdef
             AND procedure.proconfig @> ARRAY['search_path=pg_catalog']
             AND NOT pg_has_role(current_user, procedure.proowner, 'MEMBER')
         ) AS safe_guard_count,
         (
           SELECT count(*)::int
           FROM pg_class relation
           JOIN current_namespace namespace ON namespace.oid = relation.relnamespace
           WHERE relation.relname = ANY(ARRAY[
             'company_ledger_settings', 'company_ledger_accounts',
             'company_accounting_periods', 'company_journal_entries',
             'company_journal_lines', 'company_transaction_references',
             'company_ledger_audit'
           ])
             AND relation.relrowsecurity
             AND relation.relforcerowsecurity
         ) AS forced_rls_count,
         (
           SELECT count(*)::int
           FROM pg_policies policy
           WHERE policy.schemaname = current_schema()
             AND policy.tablename = ANY(ARRAY[
               'company_ledger_settings', 'company_ledger_accounts',
               'company_accounting_periods', 'company_journal_entries',
               'company_journal_lines', 'company_transaction_references',
               'company_ledger_audit'
             ])
             AND policy.policyname IN ('company_ledger_tenant_read', 'company_ledger_tenant_write')
             AND policy.qual LIKE '%ledgerops_company_scope_allowed%'
             AND (policy.with_check IS NULL OR policy.with_check LIKE '%ledgerops_company_scope_allowed%')
         ) AS tenant_policy_count,
         (
           SELECT count(*)::int
           FROM pg_policies policy
           WHERE policy.schemaname = current_schema()
             AND policy.tablename = ANY(ARRAY[
               'company_ledger_settings', 'company_ledger_accounts',
               'company_accounting_periods', 'company_journal_entries',
               'company_journal_lines', 'company_transaction_references',
               'company_ledger_audit'
             ])
         ) AS all_ledger_policy_count,
         (
           SELECT count(*)::int
           FROM pg_trigger trigger_row
           JOIN pg_class relation ON relation.oid = trigger_row.tgrelid
           JOIN current_namespace namespace ON namespace.oid = relation.relnamespace
           WHERE trigger_row.tgname IN (
             'company_ledger_settings_context',
             'company_ledger_accounts_context',
             'company_accounting_periods_context',
             'company_journal_entries_context',
             'company_transaction_references_context',
             'company_ledger_audit_context'
           )
             AND NOT trigger_row.tgisinternal
             AND trigger_row.tgenabled <> 'D'
         ) AS actor_context_trigger_count
     )
     SELECT
       role.rolsuper AS is_superuser,
       role.rolcreaterole AS can_create_roles,
       role.rolcreatedb AS can_create_databases,
       role.rolbypassrls AS can_bypass_rls,
       has_schema_privilege(current_user, current_schema(), 'CREATE') AS can_create_in_schema,
       owned_objects.owns_protected_objects,
       privilege_checks.can_mutate_authorization,
       privilege_checks.can_use_unsafe_ledger_privileges,
       privilege_checks.has_required_ledger_privileges,
       privilege_checks.has_context_function_privileges,
       lock_checks.has_validated_posting_lock,
       lock_checks.safe_guard_count,
       lock_checks.forced_rls_count,
       lock_checks.tenant_policy_count,
       lock_checks.all_ledger_policy_count,
       lock_checks.actor_context_trigger_count,
       ledgerops_context_key_configured() AS has_context_key
     FROM pg_roles role
     CROSS JOIN owned_objects
     CROSS JOIN privilege_checks
     CROSS JOIN lock_checks
     WHERE role.rolname = current_user`,
    [options.localAccountManagement === true],
  )

  const role = result.rows[0]
  if (!role
    || role.is_superuser
    || role.can_create_roles
    || role.can_create_databases
    || role.can_bypass_rls
    || role.can_create_in_schema
    || role.owns_protected_objects
    || role.can_mutate_authorization
    || role.can_use_unsafe_ledger_privileges
    || !role.has_required_ledger_privileges
    || !role.has_context_function_privileges
    || !role.has_validated_posting_lock
    || role.safe_guard_count !== 6
    || role.forced_rls_count !== 7
    || role.tenant_policy_count !== 14
    || role.all_ledger_policy_count !== 14
    || role.actor_context_trigger_count !== 6
    || !role.has_context_key) {
    throw new Error('Ledger database role failed the required least-privilege or posting-lock checks.')
  }
  if (options.localAccountManagement) {
    const local = await client.query<{ safe: boolean }>(
      `SELECT COALESCE((
        SELECT relation.relrowsecurity AND relation.relforcerowsecurity
          AND NOT pg_has_role(current_user, relation.relowner, 'MEMBER')
          AND has_table_privilege(current_user, relation.oid, 'SELECT')
          AND NOT has_table_privilege(current_user, relation.oid, 'INSERT')
          AND NOT has_table_privilege(current_user, relation.oid, 'UPDATE')
          AND NOT has_table_privilege(current_user, relation.oid, 'DELETE')
          AND NOT has_table_privilege(current_user, relation.oid, 'TRUNCATE')
          AND NOT has_table_privilege(current_user, relation.oid, 'TRIGGER')
          AND (SELECT count(*) FROM pg_policy WHERE polrelid = relation.oid) = 1
          AND EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = relation.oid
            AND polname = 'local_system_account_read' AND polcmd = 'r')
          AND EXISTS (SELECT 1 FROM pg_trigger trigger_data
            JOIN pg_proc procedure ON procedure.oid = trigger_data.tgfoid
            WHERE trigger_data.tgrelid = to_regclass('company_ledger_accounts')
              AND trigger_data.tgname = 'ledgerops_local_account_guard'
              AND trigger_data.tgenabled IN ('O', 'A')
              AND procedure.oid = to_regprocedure('ledgerops_local_account_guard()')
              AND NOT pg_has_role(current_user, procedure.proowner, 'MEMBER'))
          AND has_table_privilege(current_user, to_regclass('company_ledger_accounts'), 'INSERT')
        FROM pg_class relation WHERE relation.oid = to_regclass('ledgerops_local_system_accounts')
      ), false) AS safe`,
    )
    if (!local.rows[0]?.safe) throw new Error('Local account-management database safeguards are missing.')
    const audit = await client.query<{ safe: boolean }>(
      `SELECT COALESCE((
        SELECT relation.relrowsecurity AND relation.relforcerowsecurity
          AND NOT pg_has_role(current_user, relation.relowner, 'MEMBER')
          AND has_table_privilege(current_user, relation.oid, 'SELECT')
          AND has_table_privilege(current_user, relation.oid, 'INSERT')
          AND NOT has_table_privilege(current_user, relation.oid, 'UPDATE')
          AND NOT has_table_privilege(current_user, relation.oid, 'DELETE')
          AND NOT has_table_privilege(current_user, relation.oid, 'TRUNCATE')
          AND NOT has_table_privilege(current_user, relation.oid, 'TRIGGER')
          AND (SELECT count(*) FROM pg_policy WHERE polrelid = relation.oid) = 2
          AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = current_schema()
            AND tablename = relation.relname AND policyname = 'local_validation_read'
            AND cmd = 'SELECT' AND qual LIKE '%ledgerops_company_scope_allowed%')
          AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = current_schema()
            AND tablename = relation.relname AND policyname = 'local_validation_insert'
            AND cmd = 'INSERT' AND with_check LIKE '%ledgerops_company_scope_allowed%')
          AND (SELECT count(*) FROM pg_trigger WHERE tgrelid = relation.oid AND NOT tgisinternal
            AND tgenabled IN ('O', 'A')
            AND tgname IN ('local_validation_actor', 'local_validation_immutable', 'local_validation_no_truncate')) = 3
          AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = relation.oid
            AND tgname = 'local_validation_actor' AND tgenabled IN ('O', 'A')
            AND tgfoid = to_regprocedure('ledgerops_local_validation_guard()'))
          AND (SELECT count(*) FROM pg_trigger WHERE tgrelid = relation.oid
            AND tgname IN ('local_validation_immutable', 'local_validation_no_truncate')
            AND tgenabled IN ('O', 'A')
            AND tgfoid = to_regprocedure('ledgerops_company_ledger_audit_immutable()')) = 2
          AND NOT pg_has_role(current_user, (SELECT proowner FROM pg_proc
            WHERE oid = to_regprocedure('ledgerops_local_validation_guard()')), 'MEMBER')
        FROM pg_class relation WHERE relation.oid = to_regclass('ledgerops_local_journal_validations')
      ), false) AS safe`,
    )
    if (!audit.rows[0]?.safe) throw new Error('Local journal-validation audit safeguards are missing.')
  }
}
