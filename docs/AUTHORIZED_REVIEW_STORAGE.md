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

## Step 4F trusted evidence contract

`server/companyReviewEvidence.ts` defines a pure contract for constructing and
checking review evidence from a trusted server-resolved snapshot. It validates
firm/company ownership, requires at least one uniquely referenced
`company-ledger` source row with a positive version and canonical update time,
derives a stable finding ID from rule and source identities, and computes a
SHA-256 fingerprint over canonical source facts, scope, references and versions.
Evidence metadata includes source references/versions, server creation time and
the latest source update time. Recomputing against fresh facts rejects changed
versions or content, changed references, altered fingerprints and cross-scope
substitution.

The current application has no authoritative firm-owned accounting transaction
table to provide these snapshots. `src/services/reviewFindings.ts` builds the
live queue from frontend state and its `sourceFingerprint` is a non-cryptographic
browser-side comparison; it is not trusted evidence. `server/transactionRegistry.ts`
is a server-built but fictional Demo Mode registry: it combines demo fixtures,
demo manual entries and demo payments, explicitly excludes browser-only edits
and QuickBooks, and does not provide firm ownership or source versions. The
legacy `review_decisions` store similarly records demo and QuickBooks Sandbox
workflow history, not authoritative firm ledger evidence. QuickBooks Sandbox
records remain sandbox data and are not treated as production accounting
records.

This contract is intentionally not wired to the authenticated adapter, routes,
database, frontend or desktop demo. Its fictional tests verify deterministic
generation, ownership scope, missing/unsupported records, version/content
freshness and tampering. The existing PostgreSQL adapter tests separately cover
real-session membership authorization and archived-company writes. Fresh-source
validation is therefore **not yet atomic with `decide`**; no production
decisions may rely on this helper until an authoritative provider is implemented
to load and lock its company-owned source rows in the adapter's transaction.
Migration 008 also has nowhere to persist source references/versions or an
evidence-provisioning audit event. Those persistence and transactional
requirements need a new migration and provider design; migrations 001–008 were
left unchanged for Step 4F.

Future cloud and offline implementations can share the canonical snapshot,
finding-ID and fingerprint rules. Cloud must provide fresh records from the
authorized company transaction. Offline use must verify those same facts
against trusted, versioned encrypted local records and an approved device
authorization lease; this contract alone grants no permission, proves no source
authority and does not authorize offline writes or synchronization.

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
