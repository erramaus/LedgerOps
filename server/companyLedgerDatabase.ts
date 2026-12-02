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

export async function assertCompanyLedgerRuntimeRole(client: Pick<PoolClient, 'query'>) {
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
             'company_ledger_audit'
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
             'ledgerops_company_ledger_actor_guard'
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
             'company_ledger_audit'
           ]) AS protected(table_name)
           CROSS JOIN unnest(ARRAY['TRUNCATE', 'TRIGGER']) AS permission(privilege)
           WHERE has_table_privilege(
             current_user,
             to_regclass(format('%I.%I', current_schema(), protected.table_name)),
             permission.privilege
           )
         ) AS can_use_unsafe_ledger_privileges,
         NOT EXISTS (
           SELECT 1 FROM (VALUES
             ('company_ledger_settings','SELECT'), ('company_ledger_settings','INSERT'), ('company_ledger_settings','UPDATE'),
             ('company_ledger_accounts','SELECT'),
             ('company_accounting_periods','SELECT'), ('company_accounting_periods','INSERT'),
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
         ) AS has_required_ledger_privileges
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
             'ledgerops_company_ledger_actor_guard'
           )
             AND procedure.prosecdef
             AND procedure.proconfig @> ARRAY['search_path=pg_catalog']
             AND NOT pg_has_role(current_user, procedure.proowner, 'MEMBER')
         ) AS safe_guard_count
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
       lock_checks.has_validated_posting_lock,
       lock_checks.safe_guard_count
     FROM pg_roles role
     CROSS JOIN owned_objects
     CROSS JOIN privilege_checks
     CROSS JOIN lock_checks
     WHERE role.rolname = current_user`,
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
    || !role.has_validated_posting_lock
    || role.safe_guard_count !== 2) {
    throw new Error('Ledger database role failed the required least-privilege or posting-lock checks.')
  }
}
