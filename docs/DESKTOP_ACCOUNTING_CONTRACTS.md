# Proposed shared accounting workflow contracts

`shared/accountingWorkflowContracts.ts` defines proposed interfaces and pure
preflight checks. It is not connected to the web server or desktop service and
does not authorize, mutate, post, close, reconcile, synchronize or persist
anything. Passing a preflight is **not** permission to execute a write.

## Required adapter guarantees

Every command targets an existing stable record ID and expected positive version
in a firm/company scope. Context and actor identity must come from a trusted
authenticated session or, eventually, a verified device authorization, never
from renderer input. An adapter must verify active membership, operation-specific
permission, company ownership and archive restrictions, load the record and
current evidence, check its version and validate, then atomically commit the
change and immutable audit event. The audit must record actor, company, record,
operation, versions, time and the appropriate reason/evidence and before/after
details. Failure or audit failure rolls back the entire write.

All referenced accounts, lines, transactions, periods, evidence and documents
must belong to the same company and appropriate source. Stale versions or
changed evidence conflict; unauthorized access must not return success. IDs
are stable, but generated IDs for offline creation and synchronization
operation IDs, retry/idempotency and conflict resolution are **not defined**.
The existing firm request PostgreSQL adapter must retain membership and company
row locks inside its transaction; the proposed interface does not replace it.

## Scope and gaps

| Workflow | Proposed contract and reuse | Missing before a shared adapter |
|---|---|---|
| Categorization | Stable line/account IDs and version; structural duplicate checks. | Validate authoritative source lines, totals and eligible accounts atomically. QuickBooks uses its own SyncToken and server-side restrictions; an annotation is not a ledger update. |
| Journal draft | Reuses the existing **demo-specific** account, period and double-entry validation. | Define real company chart and period validation, creation/version-zero semantics, posting permissions and transaction safeguards. No posting is provided. |
| Reconciliation completion | Reuses `validateCompletion` on authoritative evidence. | Lock fresh source and previous reconciliations, enforce month and cross-record rules, derive prior/source data and audit atomically. No completion is provided. |
| Month-end signoff | Rebuilds the existing checklist and checks fingerprint, notes and closed state. | Recompute all evidence under a coherent transactional snapshot; enforce permission, signoff history and closing/reopening safeguards. A progress mark is not a signoff. |
| Client request status | Reuses firm-owned request status validation; completion remains prohibited by that contract. | Map the web demo request workflow and firm-owned store separately; implement scoped versioned activity and retain membership locks. |
| Review decision | Requires fresh evidence fingerprint and reason for dismissal. Resolution is derived from evidence, not a selected status. | Define authoritative source fingerprint and evidence loading, append-only decision history, current state transitions and conflict policy. Desktop transaction-only flags are not the web findings queue. |

The common interface applies only to firm/company-owned internal records. It
cannot safely abstract away QuickBooks authentication, sandbox restrictions,
SyncTokens and remote write behavior. Existing demo, QuickBooks and firm-owned
request models have different semantics; no claim of interchangeable adapters
is made. Categorization and journal validators are preflights, not complete
accounting or posting rules.

## Offline and cloud boundary

Currently **no real operation is authorized offline**: no device lease, user
identity, revocation enforcement, encrypted storage or permissions policy exists.
After those controls are designed and verified, local draft and review work
could be considered for offline use with signed scoped grants, expiration,
auditable writes and conflict handling. Reconciliation completion, formal
signoffs and request status changes require an explicit future policy and
revalidation of authoritative evidence; they are not authorized offline now.
Cloud authorization and reconciliation are required before shared changes can
be accepted. QuickBooks access and writes require a real online authenticated
session and the existing QuickBooks controls; never queue them as offline writes.
Month-end close and journal posting remain out of scope.

The desktop demo uses fictional in-memory annotations and drafts only. It
does not implement this adapter, authoritative versions or audit history.
See [desktop demo limitations](../desktop-demo/README.md).

Step 4B adds a separate fictional review-decision adapter fixture and a
narrower proposed storage contract; see
[authorized review storage](./AUTHORIZED_REVIEW_STORAGE.md). It does not
provide real authentication or change the desktop service.

Step 4D adds a disconnected authenticated PostgreSQL review-decision adapter
and migration 008. It uses server-session owner identity plus locked firm and
company membership checks, but has no route integration or trusted source
evidence importer yet. It does not enable desktop/offline access.

Step 4F adds a pure shared-semantics evidence contract in
`server/companyReviewEvidence.ts`: cloud and a future offline adapter can use
the same canonical finding IDs, source versions and SHA-256 fingerprint rules.
It is not connected to the PostgreSQL decision adapter and is not an
authorization mechanism. No authoritative firm-owned accounting source or
trusted offline source store currently supplies snapshots, so evidence
freshness is not yet verified transactionally and no real or offline review
decision may rely on it.
