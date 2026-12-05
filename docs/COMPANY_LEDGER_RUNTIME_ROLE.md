# Company Ledger Runtime Role and Tenant Isolation (Step 4P)

## Scope and status

Migration 012 enables and forces row-level security (RLS) on all seven company
ledger tables. The API server must use a dedicated PostgreSQL login configured
only as `LEDGEROPS_LEDGER_DATABASE_URL`; it must never fall back to
`DATABASE_URL`. This login is not a table, schema, or function owner and does
not have `BYPASSRLS`. Keep connection strings and signing keys in a local
secret manager or ignored local environment file, never in source control,
logs, support output, or documentation.

The verifier is:

```powershell
npx.cmd tsx scripts/verify-company-ledger-role.ts
```

It reads the dedicated runtime URL and `LEDGEROPS_LEDGER_CONTEXT_SECRET`,
checks least-privilege grants, forced RLS, policies, actor triggers, the
posting lock, and verifies that the application signing key matches the
protected database key. It prints only a redacted pass/fail result. It does not
run migrations or verify external deployment secrets. Do not point it at a
production database for this local development procedure.

The normal production server does not mount the API router, and production UI
builds cannot reach the local connected workspace. The separate localhost
development server can mount it only after its startup role and signing-key
checks; see [the accounting development guide](./ACCOUNTING_WORKSPACE_DEVELOPMENT.md).
The verifier is not permission to mount production routes or enable posting.

## Disposable PostgreSQL role setup

Run the following as a disposable database administrator only, after applying
migrations 001–012 to a disposable PostgreSQL 18 database. `pgcrypto` must be
available to the migration role. Substitute the schema and role identifiers
for the local test database. Set a random password using a secure local prompt
or secret manager; do not put a real password in a SQL transcript or shell
history.

```sql
CREATE ROLE ledgerops_runtime
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ledgerops_runtime;

GRANT EXECUTE ON FUNCTION
  public.ledgerops_company_context_claims(),
  public.ledgerops_company_scope_allowed(uuid,uuid,boolean),
  public.ledgerops_context_key_configured()
TO ledgerops_runtime;

GRANT SELECT ON
  firms, firm_users, firm_memberships, firm_clients, client_memberships
TO ledgerops_runtime;

GRANT SELECT, INSERT, UPDATE ON company_ledger_settings TO ledgerops_runtime;
GRANT SELECT, UPDATE ON company_ledger_accounts TO ledgerops_runtime;
GRANT SELECT, INSERT, UPDATE ON company_accounting_periods TO ledgerops_runtime;
GRANT SELECT, INSERT, UPDATE ON company_journal_entries TO ledgerops_runtime;
GRANT SELECT, INSERT, DELETE ON company_journal_lines TO ledgerops_runtime;
GRANT SELECT ON company_transaction_references TO ledgerops_runtime;
GRANT SELECT, INSERT ON company_ledger_audit TO ledgerops_runtime;
```

Use the actual migration schema instead of `public` when the disposable
database uses a separate schema. The grants intentionally provide no
authorization-table writes, context-key access, account inserts/deletes,
period deletes, audit updates/deletes, `TRUNCATE`, trigger or policy
administration, schema creation, ownership, or RLS bypass. Account updates are
actor-bound, company-scoped, versioned, and audited. Period updates are
restricted by the database to valid, versioned, audited state transitions;
reopening a closed period requires an active owner. The tables and
security-definer functions must remain owned by a separate migration owner
role.

## Signing key setup

Generate one random 32-byte key and encode it as 64 hexadecimal characters.
Set that value in the local backend environment as
`LEDGEROPS_LEDGER_CONTEXT_SECRET`. To provision the matching value into a
**local disposable database only**, set:

- `LEDGEROPS_LEDGER_MIGRATION_DATABASE_URL` to a migration-owner URL whose
  host is loopback and database name includes `test`.
- `LEDGEROPS_LEDGER_CONTEXT_SECRET` to the same 64-character hexadecimal key.

Then run:

```powershell
npx.cmd tsx scripts/provision-local-ledger-context-key.ts
```

The script refuses non-loopback or non-test databases and never displays the
URL or key. It updates only the dedicated key row in the selected schema; it
does not run migrations. For a different environment, use a separately
authorized secret-provisioning procedure, not this local-only script.

The RLS context is a short-lived HMAC-signed capability created from an
authenticated server session, scoped to one firm, user, and company. PostgreSQL
validates the signature and then checks active OIDC identity mapping, firm
membership, explicit company grant, company state, and owner/bookkeeper/viewer
permissions from live authorization tables for each statement. These
authorization rows are share-locked, so a revocation serializes with in-flight
ledger work. The database never treats a client-selected GUC value as trusted:
the context setting is only a carrier for a signed ticket and is independently
verified on every RLS policy evaluation.

## What is and is not proven

- The PostgreSQL 18 integration suite creates a disposable runtime role with
  the grants above. It verifies direct SQL sees no ledger rows without a valid
  ticket, a forged GUC cannot authorize access, a signed ticket cannot read a
  second company, and revocation removes visibility. It also checks viewer
  write denial and actor binding; denies authorization-table mutation; rejects
  direct posting, removal of posting restrictions, and audit-bypassing writes.
- The service checks the role on every database transaction. A failure is
  returned as an unavailable service; it is not silently allowed to proceed.
- Service and database authorization checks are independent. RLS restricts a
  valid ticket to one company, and database checks use live grants rather than
  trusting role claims embedded in the ticket. The runtime role cannot alter
  policies, the context key, actor guards, or the posting constraint.
  Superusers and migration owners remain privileged; never use those
  credentials for ordinary application queries.
- The verifier tests the database to which its environment variable points.
  It cannot establish that Render, GitHub, or another deployment has the same
  runtime secret, grants, or signing key. No external deployment credential is
  verified by this procedure.

## Safe next gate

Keep the API router disconnected from production. Before considering production route mounting, separately
verify the intended external runtime credential and matching context key
through an authorized read-only process, and complete a security review.
Posting, QuickBooks integration, and offline synchronization remain disabled.
