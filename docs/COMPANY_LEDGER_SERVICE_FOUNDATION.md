# Company Ledger Service Foundation (Phase 13, Step 4M–4P)

## Status

The PostgreSQL service and API router are isolated and are not imported by
application routes. No ledger UI, financial posting, QuickBooks integration,
or offline synchronization is enabled. Migrations 009–011 remain unchanged;
migration 012 adds signed-context row-level security (RLS) for company ledger
data.

The PostgreSQL integration tests are part of the required PostgreSQL storage
workflow and its no-skip report gate. Step 4N reported PostgreSQL 18 CI success
for migrations 009–011 and the service. Migration 012 and the runtime role's
direct SQL isolation require a new successful PostgreSQL 18 CI run before they
can be described as verified.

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
same transaction. The service locks period and journal rows, and locks the
company settings row while provisioning periods. PostgreSQL requires UPDATE
privilege for period row locks, so the runtime role has that privilege;
migration 009 limits period updates to valid, versioned, audited state
transitions, with reopening restricted to owners. Account rows are row-locked while validating drafts; account changes remain
actor-bound, versioned, company-scoped, and audited by database triggers.
Migration 011 triggers recheck company status and actor permissions under
share locks.

## Database authorization and posting lockout

Migration 010 adds and validates
`company_journal_posting_disabled CHECK (status <> 'posted')`. This provides a
database constraint independent of service methods and rejects direct SQL
attempts to post.

Migration 011 uses `SECURITY DEFINER` trigger functions with `search_path`
pinned to `pg_catalog`. Safely schema-qualified queries retain share locks on
company and membership rows without granting the runtime role mutation access
to authorization tables.

Migration 012 enables and forces RLS on ledger settings, accounts, periods,
journal headers/lines, external references, and immutable audit history. The
backend installs a 30-second HMAC-signed context scoped to one firm, user, and
company. RLS verifies the signature in PostgreSQL and checks OIDC identity,
active firm membership, explicit company grant, archive state, and role against
live authorization tables for every statement. Authorization rows are share-
locked, ordering revocation with in-flight reads and writes. The signed GUC is
not authority by itself; forged or cross-company values fail closed.

The signature key is supplied as
`LEDGEROPS_LEDGER_CONTEXT_SECRET` to the backend and stored separately in the
protected `ledgerops_context_keys` table by a migration/admin identity. The
runtime role has no key-table access. A local-only provisioning script rejects
non-loopback hosts and database names without a `test` component.

A PostgreSQL table owner, schema owner, superuser, or role-administration
credential could remove or bypass protections. Any runtime credential must be
a dedicated least-privilege role that is not a superuser, does not have
`CREATEROLE` or `BYPASSRLS`, and is neither owner nor member of the schema,
table, or function owner role. The dedicated URL, signing key, and redacted
verification process are documented in
[COMPANY_LEDGER_RUNTIME_ROLE.md](./COMPANY_LEDGER_RUNTIME_ROLE.md). No runtime
credential or signing key has been configured or verified in an external
environment.

Migration 010 fails closed if pre-existing posted entries exist, rather than
silently accepting a ledger that violates the lockout. No production migration
has been run.

## Verification and next gate

The PostgreSQL workflow requires the service suite, migration suite, and
no-skip report gate. Local unit/type checks cannot replace PostgreSQL 18 CI for
trigger, RLS policy, role, locking, audit, or constraint behavior.

The API router validates body shapes and history cursors, derives actor
identity exclusively from the authenticated server session, rejects
development-bypass sessions, and enforces same-origin CSRF tokens for writes.
It is not mounted. Before route integration, pass the required PostgreSQL
workflow against disposable PostgreSQL 18 and verify the intended external
runtime credential and signing key separately. Preserve separation from Demo
Mode and QuickBooks Sandbox. Route mounting, QuickBooks access, financial
posting, and offline synchronization require separate approval and review.
