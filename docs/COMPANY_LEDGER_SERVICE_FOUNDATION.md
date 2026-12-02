# Company Ledger Service Foundation (Phase 13, Step 4M)

## Status

The PostgreSQL service is isolated and is not imported by application routes.
No ledger UI, financial posting, QuickBooks integration, or offline
synchronization is enabled. Migration 010 adds a database constraint that
rejects every journal entry with `status = 'posted'`; migrations 001–009 remain
unchanged.

The PostgreSQL integration tests were added to the required PostgreSQL storage
workflow and its report gate. PostgreSQL was unavailable locally, so the
database integration results remain pending CI. Do not describe the new
service or migration 010 as PostgreSQL-verified until that workflow passes.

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

Writes run in PostgreSQL transactions, lock the relevant company, membership,
grant, period, journal, and account rows, require expected versions, validate
drafts against authoritative database records, and write audit events in the
same transaction. The shared company-ledger validator remains the accounting
contract. No account-creation, period-reopening, or posting operation is
provided.

## Posting lockout and credential requirements

Migration 010 adds and validates
`company_journal_posting_disabled CHECK (status <> 'posted')`. This provides a
database constraint independent of service methods and rejects direct SQL
attempts to post, including attempts by the simulated application role in the
integration tests.

A PostgreSQL table owner, schema owner, superuser, or role-administration
credential could remove or bypass protections. The service therefore fails
closed when connected as such a role. Any eventual runtime credential must be
a dedicated least-privilege role that is not a superuser, does not have
`CREATEROLE`, and is neither owner nor member of the schema/table-owner role.
That runtime credential setup has not been configured or verified in any
external environment. Do not deploy or enable ledger routes until this
separation is independently established.

Migration 010 will fail closed if pre-existing posted entries exist, rather
than silently accepting a ledger that violates the lockout. No production
migration has been run.

## Verification and next gate

The PostgreSQL workflow requires the service suite and migration-010 test; its
sanitized report allowlist and assertion gate include the new suite. Local
unit/type checks can verify non-database behavior but cannot replace PostgreSQL
18 CI for trigger, role, locking, audit, or constraint behavior.

Before any route integration, run the required PostgreSQL workflow against
disposable PostgreSQL 18 and resolve any failures. Separately verify that the
intended runtime role cannot alter the lockout. Preserve the separation from
Demo Mode and QuickBooks Sandbox. Route mounting, CSRF integration, QuickBooks
access, financial posting, and offline synchronization require separate
approval and review.
