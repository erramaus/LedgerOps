# Authorized review-decision storage foundation

The selected low-risk operation records a review decision; it does not mark a
finding resolved, change a ledger, or perform a QuickBooks write. The
`AuthorizedReviewStore` contract requires a trusted authenticated actor,
firm/company scope, expected version and fresh evidence fingerprint. Writes
require an active explicit company write grant and a non-archived company.
Reads require an active read grant and may include archived companies.
Mutations and append-only audit entries must succeed or fail atomically.

`test-support/fictionalAuthorizedReviewStore.ts` is an isolated fixture, not a
production or desktop adapter. It contains two hardcoded fictional records and
simulated actors and grants. Opaque fixture tokens only model an authentication
boundary; the fixture issuer is not an identity provider. No caller-supplied
actor ID is trusted by the store. A synchronous check, record update and audit
append are published as a single in-memory state replacement without an await
or external callback. The failure test injects an error before publication.
Audit reads return detached copies. A record's evidence is fixed fixture data;
the existing preflight checks dismissal reasons and rejects stale fingerprints.

The test demonstrates competing calls in one JavaScript process, not parallel
threads, multi-process safety, durable transactions, real identity verification,
access revocation across devices, or crash recovery. The fixture accepts
fictional input only and must not be used for actual customer records.

## PostgreSQL fixture and remaining requirements

Step 4C adds a separate PostgreSQL test adapter and fictional schema in
`test-support`, with simulated actor tokens. It is not connected to the web
server, desktop demo or real authentication. The fixture takes share locks on
firm membership, company grant and archive rows and locks the finding row;
it updates the finding and inserts audit in one transaction. Its evidence is a
column on that locked finding, not the web application's source evidence.
Fixture audit rows have update/delete rejection triggers and a unique
record/version constraint. The schema owner can bypass or change those
protections; production permissions require a separate design.

The test suite requires an explicitly configured local disposable test
database, and CI requires every named test to pass without skips. A duplicate
command with the same expected version is rejected as stale. There is no
operation ID: a caller submitting a new version cannot be deduplicated as the
same logical operation. No general retry/idempotency guarantee is claimed.
CI or local results must be reported separately from this design.

## Step 4D authenticated PostgreSQL adapter

`server/companyReviewDecisionStore.ts` adds a disconnected PostgreSQL adapter
using `firm_users`, `firm_memberships`, `client_memberships` and `firm_clients`.
`authenticatedReviewActorFromSession()` accepts only a live session with a
server-issued `ownerIdentity`; it returns an opaque process-local token, not
renderer-provided user or firm identifiers. Each adapter transaction resolves
the OIDC issuer/subject and bound owner IDs against PostgreSQL, requires active
owner membership and active explicit client membership, and locks those
membership and company rows `FOR SHARE`. Writes reject archived companies and
lock the company finding row `FOR UPDATE`; evidence and version validation,
decision update and audit insert share the transaction. Existing membership
revocation and archive updates therefore wait for an in-flight authorized
operation, or are observed and denied if they commit first.

Migration 008 adds separate `firm_review_decisions` and
`firm_review_decision_audit` tables. Migrations 001–007 are unchanged; the
legacy global `review_decisions` store and routes are untouched. Audit entries
have firm/company/finding ownership, actor membership, version/evidence/state
details, unique record-version enforcement, and update/delete/truncate guards.
The Step 4C fixture remains separate from this adapter.

This is not yet a production accounting workflow. No API route constructs or
calls the adapter, and there is no trusted server-side finding importer. The
decision row must be provisioned from authoritative company-owned review
evidence by a future server-side integration; this adapter compares the
submitted expected fingerprint with the fingerprint stored on that row but
cannot itself recompute source evidence. Do not populate those rows from
renderer input or claim source-evidence freshness until that integration is
designed and tested. Session-to-actor derivation must be invoked only after
the existing real-session/CSRF middleware; dev bypass has no owner binding and
QuickBooks routes remain separate.

PostgreSQL integration coverage is included in the required PostgreSQL CI
workflow and its no-skips gate. Local tests require an explicitly configured
loopback disposable database. Do not run these migrations against production
as part of this step.

## Encrypted SQLite adapter requirements

First establish verified device authorization, scoped permissions, lease expiry,
revocation behavior, encrypted database/key lifecycle and recovery. One
transaction must cover local permission state, company archive state, record,
authoritative evidence and audit; serialize competing writers, enforce version
and uniqueness constraints, and test crash rollback, recovery and encrypted
WAL/journal behavior. Local authorization cannot discover a cloud revocation
while disconnected; a separately approved offline policy must define its
maximum exposure and fail-closed behavior. IDs, idempotency, synchronization and
conflict resolution remain unspecified. Neither database adapter is implemented.
