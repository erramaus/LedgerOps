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

Bind actor to a verified session and authorize within each database transaction.
Lock the active firm/company membership, grant, archive state and finding row
in a consistent order, and recheck permission, expected version and
authoritative evidence. Prevent concurrent permission revocation, archiving,
source changes and writes from racing the transaction. Atomically update the
finding and insert an immutable audit record with scoped ownership, actor,
previous/new versions, fingerprint, reason and timestamp; roll back both on any
failure. Enforce uniqueness and integrity in the schema and test actual
concurrent transactions, rollback, access denial and lock behavior against
disposable PostgreSQL. The existing PostgreSQL review store does not yet
provide this combined company-authorization contract; do not assume it does.
Do not weaken the existing firm-request membership locks.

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
