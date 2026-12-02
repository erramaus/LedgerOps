# Company Ledger Service Foundation (Phase 13, Step 4M–4O)

## Status

The PostgreSQL service and API router are isolated and are not imported by
application routes. No ledger UI, financial posting, QuickBooks integration,
or offline synchronization is enabled. Migration 010 adds a database
constraint that rejects every journal entry with `status = 'posted'`;
migrations 001–009 remain unchanged.

The PostgreSQL integration tests are part of the required PostgreSQL storage
workflow and its no-skip report gate. Step 4N reported PostgreSQL 18 CI success
for migrations 009–011 and the service. Step 4O's tightened runtime-role
grants, additional direct-SQL rejection cases, and API/configuration tests
require a new PostgreSQL 18 CI run before they can be described as verified.

## Service boundary

`server/companyLedgerService.ts` accepts a server-issued actor capability, a
company ID, and validated command data. The capability is created only from a
real authenticated session containing the OIDC subject and verified owner
identity; demo-bypass sessions, missing identity, and expired sessions are
rejected. Actor identity is never accepted from command data.

Each operation resolves the actor's active firm membership and explicit active
company grant from PostgreSQL. Owners and explicitly granted bookkeepers may
manage accounting records; `client_viewer` is read-only. The current login
implementation remains owner-only, and no new login flow is included.

The service provides:

- Account listing and period reads.
- Audited, idempotent monthly period provisioning.
- Owner-only fiscal-year start-month configuration with optimistic version
  checking.
- Journal draft creation, editing, validation, soft deletion, and paginated
  history reads.

Writes run in PostgreSQL transactions, require expected versions, validate
drafts against authoritative database records, and write audit events in the
same transaction. The service locks period, journal, and account rows. Database
triggers recheck company status and actor permissions under share locks; the
runtime role needs no UPDATE grant on firm or company membership tables.
Read operations recheck current membership and grants but do not lock those
rows, so a read already in flight can complete during a concurrent revocation;
requests that start after revocation commits are denied. The shared
company-ledger validator remains the accounting contract. No account-creation,
period-reopening, or posting operation is provided.

## Posting lockout and credential requirements

Migration 010 adds and validates
`company_journal_posting_disabled CHECK (status <> 'posted')`. This provides a
database constraint independent of service methods and rejects direct SQL
attempts to post, including attempts by the simulated application role in the
integration tests.

Migration 011 replaces the company/actor trigger functions with
`SECURITY DEFINER` variants whose `search_path` is pinned to `pg_catalog`.
They use safely schema-qualified dynamic queries to retain share locks on
company and membership rows without granting the application role permission
to update authorization data. This supports write-time revocation/archive
serialization while keeping application grants least-privilege.

A PostgreSQL table owner, schema owner, superuser, or role-administration
credential could remove or bypass protections. The service therefore fails
closed unless the dedicated runtime role has only the documented privileges,
cannot mutate authorization data, and cannot alter protected objects/functions.
The dedicated `LEDGEROPS_LEDGER_DATABASE_URL` configuration and redacted
verification CLI are documented in
[COMPANY_LEDGER_RUNTIME_ROLE.md](./COMPANY_LEDGER_RUNTIME_ROLE.md). No runtime
credential is configured or verified in an external environment. The
migrations do not implement row-level security: direct SQL using this
server-only role can read across companies, while service operations enforce
the authenticated actor's company grant. Do not expose the credential or
enable ledger routes until the remaining credential-compromise boundary is
resolved.

Migration 010 will fail closed if pre-existing posted entries exist, rather
than silently accepting a ledger that violates the lockout. No production
migration has been run.

## Verification and next gate

The PostgreSQL workflow requires the service suite and migration-010 test; its
sanitized report allowlist and assertion gate include the new suite. Local
unit/type checks can verify non-database behavior but cannot replace PostgreSQL
18 CI for trigger, role, locking, audit, or constraint behavior.

The API router validates body shapes and history cursors, derives actor
identity exclusively from the authenticated server session, rejects
development-bypass sessions, and enforces same-origin CSRF tokens for writes.
It is not mounted. Before route integration, run the required PostgreSQL
workflow against disposable PostgreSQL 18, verify the intended runtime
credential separately, and resolve direct-credential tenant isolation.
Preserve the separation from Demo Mode and QuickBooks Sandbox. Route mounting,
QuickBooks access, financial posting, and offline synchronization require
separate approval and review.
