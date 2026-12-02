# Company Ledger Runtime Database Role (Step 4O)

## Scope and status

The ledger service must use a dedicated PostgreSQL login configured only as
`LEDGEROPS_LEDGER_DATABASE_URL`. It must never fall back to `DATABASE_URL`.
Keep this connection string in a local secret manager or an ignored local
environment file; do not put it in source control, logs, support output, or
documentation.

The role verifier is:

```powershell
npx.cmd tsx scripts/verify-company-ledger-role.ts
```

It reads the dedicated environment variable, checks the connected role's
catalog privileges and the migrations 009–011 protections, and prints only a
redacted pass/fail result. It does not configure the database, run migrations,
or verify a deployment's external secrets. Do not point it at a production
database for this development procedure.

The handlers in `server/companyLedgerApi.ts` remain unmounted from
`server/app.ts`; no production route or UI can reach them. The verifier is a
prerequisite, not permission to mount the routes or enable posting.

## Disposable database role setup

Run the following as a disposable database administrator only, after applying
migrations 001–011 to a disposable PostgreSQL 18 database. Substitute the
schema and role identifiers for the local test database. Set a random password
using a secure local prompt or secret manager; do not put a real password in a
SQL transcript or shell history.

```sql
CREATE ROLE ledgerops_runtime
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ledgerops_runtime;

GRANT SELECT ON
  firms, firm_users, firm_memberships, firm_clients, client_memberships
TO ledgerops_runtime;

GRANT SELECT, INSERT, UPDATE ON company_ledger_settings TO ledgerops_runtime;
GRANT SELECT ON company_ledger_accounts TO ledgerops_runtime;
GRANT SELECT, INSERT ON company_accounting_periods TO ledgerops_runtime;
GRANT SELECT, INSERT, UPDATE ON company_journal_entries TO ledgerops_runtime;
GRANT SELECT, INSERT, DELETE ON company_journal_lines TO ledgerops_runtime;
GRANT SELECT ON company_transaction_references TO ledgerops_runtime;
GRANT SELECT, INSERT ON company_ledger_audit TO ledgerops_runtime;
```

Use the actual migration schema instead of `public` when the disposable
database uses a separate schema. The grants intentionally provide no
authorization-table writes, account writes, audit updates/deletes, `TRUNCATE`,
trigger administration, schema creation, or ownership. The tables and the
security-definer guard functions must remain owned by a separate migration
owner role.

Set `LEDGEROPS_LEDGER_DATABASE_URL` only in the local process environment (or
an ignored local environment file loaded by `dotenv`) with the dedicated login,
then run the verifier command above. It fails closed if the URL is missing,
the runtime role is privileged/owns protected objects, required least-
privilege grants are missing, unsafe grants are present, the posting check is
not validated, or either migration 011 guard is absent, unsafe, or owned by
the runtime role.

## What is and is not proven

- The PostgreSQL 18 integration suite creates a disposable runtime role with
  the grants above. It verifies service-level company scoping and revocation,
  denies authorization-table mutation, rejects direct posting, rejects
  removing the posting constraint or changing a guard function, and confirms a
  direct ledger mutation without its required audit event fails at commit.
- The service checks the role on every database transaction. A failure is
  returned as an unavailable service; it is not silently allowed to proceed.
- Company authorization is enforced by the service against the authenticated
  OIDC actor, active firm membership, and explicit company grant. The
  migrations do **not** implement row-level security. A holder of the
  server-only database credential can issue direct SQL reads across companies
  because the runtime role needs table-level `SELECT` for service queries.
  Therefore this role is not safe to give to a browser, desktop client, or
  untrusted operator. Direct credential-compromise isolation remains a
  production prerequisite; do not claim the database login itself is
  tenant-isolated.
- The verifier tests the database to which its environment variable points.
  It cannot establish that Render, GitHub, or another deployment has the same
  runtime secret or grants. No external deployment credential is verified by
  this procedure.

## Safe next gate

Keep the API router disconnected. Before considering route mounting, separately
approve a production access design, verify the intended external runtime
credential through an authorized read-only process, resolve the server-only
credential compromise boundary, and complete a security review. Posting,
QuickBooks integration, and offline synchronization remain disabled.
