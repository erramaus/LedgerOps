# Company Ledger Integration Plan (Phase 13, Step 4L onward)

## Status and scope

Migration 009 and its PostgreSQL 18 integration suite are verified in CI. The
isolated service foundation and migration 010 posting lockout are now
implemented, but have not yet been verified against PostgreSQL in CI. The
service is not connected to an application route or UI. This document records
the architecture and integration gates; no financial posting, QuickBooks
integration, or synchronization is enabled.

The ledger is a future authoritative company-owned book, distinct from Demo
Mode and from QuickBooks data. Business and Bookkeeper modes should use the
same ledger service and accounting rules. Nothing in this plan makes the
verified schema safe to expose to production by itself.

## Existing foundations reviewed

- `server/app.ts` establishes real OIDC sessions, checks owner membership on
  authenticated requests, and applies CSRF checks to mutations. Its local
  development bypass is for demo routes only; it does not create an owner
  identity and must never authorize the ledger.
- `server/ownerMembership.ts` currently accepts a single active owner
  membership. Multiple active firm memberships and non-owner firm roles are
  not supported by this authenticated application context.
- `server/companyManagement.ts` derives firm and user IDs from the server
  session, not request bodies. Its store checks active company membership and
  uses optimistic versions on company changes.
- `server/companyReviewDecisionStore.ts` is an isolated example of a
  server-issued actor token, transaction-scoped identity and company
  authorization locks. It currently allows owners only and is not a ledger
  adapter.
- `shared/companyLedger.ts` contains scoped ledger contracts and a pure
  draft validator. It verifies company scope, date/period, active account
  references, integer cents, balanced lines, maximum totals, and reversal
  shape. Validation does not authorize or persist data.
- Migration 009 defines composite firm/company ownership, restrictive
  references, versions, transaction-linked append-only audit, active-company
  and actor guards, period state transitions, and draft/posting constraints.
  PostgreSQL CI covers these constraints with fictional fixtures.
- Existing Demo and QuickBooks accounting routes are separate. QuickBooks is
  currently sandbox-configured and must remain behind real authentication;
  neither its data nor Demo Mode data is an automatic source for this ledger.

## Proposed service architecture

Build a future service in layers, with no route importing SQL directly:

1. **Authenticated request context.** Existing real-session middleware checks
   the OIDC session, CSRF for unsafe methods, and server-resolved firm/user
   membership. A future generalized actor resolver must support authorized
   bookkeepers and read-only users without weakening the existing owner gate.
   The resolver issues an opaque, server-held actor capability; callers cannot
   provide `firmId`, `actorId`, role, or grants as authority.
2. **Company authorization.** Resolve the company under the actor's firm,
   verify active firm membership and an active explicit company grant, and
   reject archived companies for writes. Read operations also require active
   membership and a company grant. The route's company ID is only a selector;
   it never overrides the firm's authenticated scope.
3. **Domain service.** A pure service validates commands using shared ledger
   contracts and maps known validation, authorization, not-found, archived,
   and version-conflict outcomes to stable result types. It accepts a
   repository interface, not a database URL or browser-supplied snapshot.
4. **PostgreSQL adapter.** The adapter loads authoritative account, period,
   journal, line, and reference rows by composite firm/company keys. Every
   write runs in one transaction, locks relevant period/journal/account/source
   rows, checks expected versions, then writes records and audit together.
   Migration 011 makes the database actor/company triggers security-definer
   functions with a pinned `pg_catalog` search path; those triggers acquire
   authorization and company row locks without granting the runtime role
   mutation privileges on membership tables. Deferred audit constraints must
   pass at commit or the entire operation rolls back.
5. **Transport.** Future API routers do input-shape validation and call the
   service with the server-issued actor. They do not duplicate accounting
   calculations or implement their own persistence.
6. **Other adapters.** An encrypted SQLite adapter may implement the same
   domain/repository contract later, but it requires a separately approved
   local identity, encryption, key recovery, and synchronization design.

Use deterministic row locking for periods, journals, and referenced accounts,
and keep those locks through commit. For writes, the database triggers recheck
membership, company grant, and archive state while acquiring share locks; a
revocation or archive that commits first is therefore rejected. The runtime
role remains read-only on authorization tables. Read-only operations check
current membership and grants on each request but do not lock those rows, so a
read already in progress may complete while a revocation commits; requests
started after the revocation commit are denied. Expected-version updates do
not replace these authorization or data locks.

## Authorization and recommended permissions

The following is a least-privilege starting proposal, not a claim that the
current application already supports all three roles:

| Operation | Business owner | Granted bookkeeper | Read-only viewer |
|---|---|---|---|
| Read chart, periods, posted history | Yes | Yes | Yes |
| Read drafts | Yes | Yes, for granted company | No by default; confirm whether client workflow needs it |
| Read audit history | Yes | Yes, for granted company | No by default |
| Create/deactivate accounts | Yes | No initially; consider a separately granted permission later | No |
| Create/edit/delete a draft | Yes | Yes, for granted company | No |
| Close an open period | Yes | No initially | No |
| Reopen a closed period | Yes, with reason and audit | No | No |
| Prepare a posting preview | Yes | Yes, for granted company | No |
| Post, reverse, or adjust | Disabled until separate approval | Disabled until separate approval | No |

Every grant must be company-specific, active, and checked from trusted server
state. The owner role does not substitute for a required company grant in the
service contract. The database actor trigger currently requires a company grant
for bookkeepers but permits an active owner to write without one. Before an
application adapter is connected, either the service must enforce the explicit
grant for owners too and the database boundary must be brought into agreement
in a separately reviewed migration, or the owner-grant policy must be
explicitly resolved. Do not rely on that trigger alone for endpoint access.

Current `requireAuth`/owner resolution does not yet admit bookkeepers or
viewers. Do not work around that by trusting a role field in the request or by
changing the shared owner resolver to accept every role. Introduce and test a
separate, explicit authenticated company actor model before exposing the ledger
to those roles. All unsafe API methods must retain CSRF and same-origin
protections. Dev-bypass sessions must receive no ledger actor capability.

## Operations that can be implemented before posting

Subject to the authorization and posting lockout prerequisites below, the
following operations can be developed and tested independently:

- **List accounts:** company-scoped, active and inactive filters, stable
  ordering, no cross-company account leakage.
- **Create account:** owner-only initially; validate code/name/class, detect
  normalized-code conflicts, version the row, and audit atomically. Do not
  hard-delete accounts. Preserve the schema rule that an account code or class
  used by a posted entry cannot be changed.
- **View periods:** return scoped status and date boundaries. A closed or
  locked period remains readable.
- **Create draft:** validate a bounded payload; derive identity and scope on
  the server; recheck authorization in the database write triggers; lock the
  open period; load active accounts from PostgreSQL; validate balanced
  integer-cent lines and the $1 billion maximum; create draft header/lines and
  append audit in one transaction.
- **Edit draft:** require an expected journal version, lock the draft, period,
  and referenced accounts, reject archived companies or closed/locked periods,
  validate the complete proposed journal against fresh DB state, bump the
  version once for the command, and save line changes plus one audit event
  atomically. Conflict responses must not silently overwrite another edit.
- **Validate/preview:** compute balance, period, account, reference, and future
  posting checks from freshly loaded server records. Return a preview only;
  it does not change `status`, write a posting timestamp, or claim that a
  posting is authorized.
- **Journal history:** return immutable posted entries, drafts visible to the
  actor, and appropriately scoped audit history, with pagination and stable
  ordering. Every query must include both firm and company scope.
- **Draft deletion:** implement as the schema's audited soft-delete transition
  with a required reason. Never physically delete a journal or rewrite a
  posted entry.

Period creation/provisioning is not covered by the requested operations and
the schema does not seed periods. Before draft creation is usable, define a
separately authorized period-initialization service that creates valid monthly
periods without gaps/overlaps and audits each change. Do not silently create a
period in an arbitrary draft request.

## Future API shape (not implemented)

Keep all paths below under the existing authenticated API origin. Company IDs
select scope only; the server binds them to the session firm and current grant.
Mutations require CSRF, exact schemas, payload/line count bounds, and expected
versions.

| Method and path | Intended behavior |
|---|---|
| `GET /api/companies/:companyId/ledger/accounts` | List company chart |
| `POST /api/companies/:companyId/ledger/accounts` | Create an account |
| `GET /api/companies/:companyId/ledger/periods` | Read accounting periods |
| `GET /api/companies/:companyId/ledger/journals` | Paginated journal history; filters are validated |
| `GET /api/companies/:companyId/ledger/journals/:entryId` | Read scoped header, lines, and permitted history |
| `POST /api/companies/:companyId/ledger/drafts` | Create a draft only |
| `PATCH /api/companies/:companyId/ledger/drafts/:entryId` | Update a draft with `expectedVersion` |
| `DELETE /api/companies/:companyId/ledger/drafts/:entryId` | Audited soft-delete with reason and expected version |
| `POST /api/companies/:companyId/ledger/drafts/:entryId/validate` | Return a non-mutating validation/preview result |

Do not add a `/post` route in this phase. A later posting API must be separately
approved, feature-gated, idempotent, strongly authorized, and covered by
additional operational controls.

## Posting, QuickBooks, and source-of-truth prerequisites

**Posting is not operationally disabled by migration 009.** The database
trigger intentionally supports a `draft` to `posted` transition when its
accounting checks pass; the PostgreSQL tests exercise that transition directly.
There is currently no application ledger route or adapter, but a database role
with write access can still attempt the transition. Therefore, before the
ledger schema or an adapter is deployed to any environment where financial
data matters:

- use a least-privilege database role that cannot post, or add a separately
  reviewed database-level posting gate / permission boundary; a missing API
  route or UI button is not a security control;
- confirm ledger tables are not reachable through a generic SQL or
  administrative application path;
- verify backup/restore and audit retention, alerting, and an incident recovery
  procedure;
- implement explicit posting authorization, an idempotency key, duplicate
  request handling, immutable posted-entry checks, open-period locks,
  full-balance/account validation, and atomic audit;
- define owner approval, two-person review if required, and opening-balance
  evidence provenance; the current opening-entry fingerprint field only
  checks shape and is not by itself proof of trusted source evidence;
- obtain owner approval for the accounting policy, posting permissions,
  close/reopen policy, audit retention, and supported currency/basis; and
- require PostgreSQL CI coverage for direct boundary attacks as well as API
  behavior before enabling any posting capability.

QuickBooks must remain an external integration, not a competing local source
of truth. Current integration is sandbox-configured; do not activate
production access or mix sandbox and production records. Before any import or
write-back, decide the authoritative system per company, mapping of realm and
external entity IDs, `SyncToken`/version conflict behavior, idempotency,
duplicate detection, reconciliation ownership, and whether local or external
changes can ever post. Preserve external source snapshots and references as
provenance. Do not silently overwrite either system or import demo fixtures as
real evidence.

## Encrypted SQLite and future offline drafts

Web and desktop should share the pure company ledger contracts, command
validation, stable IDs, integer-cent amounts, and expected-version conflict
semantics. The eventual SQLite adapter must enable foreign keys on every
connection, use composite company ownership, and commit a draft plus its audit
atomically. It must not regard a client-side identity or stored grant as
current cloud authorization.

For the first desktop stage, allow only local drafts in an encrypted,
device-bound store after encryption, credential/key recovery, revocation,
multi-user isolation, backup, crash recovery, and data-erasure behavior are
verified. Do not offline-post. Draft sync is a later separately approved
protocol: stable operation IDs, base versions, server-side authorization on
replay, conflict surfacing (never last-write-wins), idempotent retries, and
audit of accepted/rejected operations are required. No synchronization is
implemented or approved by this plan.

## Remaining safeguards and integration gates

1. Migration 010 now blocks every `posted` journal row with a validated
   database constraint. Migration 011 preserves database authorization row
   locks without granting membership-table update privileges. The service
   rejects superuser, schema/table-owner, and role-administration database
   credentials. The actual runtime credential still must be provisioned and
   independently verified as least-privilege before deployment; that
   environment configuration is not established here.
2. The service requires an explicit active company grant for owners and
   bookkeepers, even though migration 009's actor trigger treats owners
   differently. Keep the service as the only future application write boundary
   unless that DB/service discrepancy is separately resolved.
3. The actor factory requires a real authenticated owner session and rejects
   the demo bypass. Existing session resolution remains owner-only; additional
   bookkeeper/viewer login and identity provisioning are not implemented.
4. The service provides audited monthly-period provisioning and fiscal-year
   start configuration. Migration 009 still seeds no periods; onboarding must
   call an authorized service operation before draft creation.
5. Add privacy-reviewed audit detail schemas, retention, restricted
   audit readers, monitoring, and restore validation.
6. Require the PostgreSQL service, authorization-lock, and posting-lockout
   tests in PostgreSQL 18 CI. Add route/CSRF tests if and when routes are
   separately approved.
7. Decide production rollout/rollback, schema
   availability, company onboarding, chart templates, fiscal settings, and
   data migration policy. Do not modify migrations 001–009.
8. Keep Demo Mode tests and QuickBooks Sandbox tests separate. Do not change
   production accounting routes, UI, QuickBooks access, or deploy settings.

## Recommended implementation sequence

1. **Step 4M — Isolated service and lockout:** implemented without mounting
   routes or changing UI. Complete PostgreSQL 18 CI verification before
   treating the database behavior as verified.
2. **Step 4N — Runtime privilege and integration readiness:** prove the
   intended runtime database role cannot alter the lockout, verify service
   tests in PostgreSQL 18 CI, and resolve the remaining onboarding and audit
   requirements. Do not connect application routes in this step.
3. **Step 4O — API integration review:** separately approve authenticated
   routes, CSRF, response shapes, error mapping, and browser behavior. Keep the
   ledger UI hidden until this review passes.
4. **Later posting approval:** only after owner-approved policies,
   least-privilege database controls, backup/recovery, evidence provenance,
   audit monitoring, and independent accounting/security review.
5. **Later desktop work:** encrypted SQLite drafts and device security first;
   synchronization only after a separately reviewed conflict and revocation
   protocol.
