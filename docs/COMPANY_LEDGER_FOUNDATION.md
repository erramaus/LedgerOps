# Company-owned ledger foundation (Step 4G)

## Recommended architecture

Use one normalized, double-entry ledger per firm-owned company for both
Business and Bookkeeper modes. The `firms.account_type` setting controls firm
workflow and company limits; it must not select a different accounting data
model. Every account, period, journal entry, journal line, transaction reference
and audit event is owned by both `firm_id` and `company_id`. The company FK is
the ownership boundary; user permissions remain a separate, transactional
authorization check.

The initial shared model and pure draft validator are in
`shared/companyLedger.ts`. It layers firm/company ownership, stable record IDs,
positive versions and explicit accounting periods around the existing shared
account classifications and integer-cent double-entry model. The validator
accepts drafts only, verifies same-company active accounts and open periods,
requires at least two one-sided positive-cent lines and balanced totals, and
checks transaction-reference ownership. It is not a storage adapter or posting
authorization.

Posted entries should be immutable. Draft edits increment the record version
and append an audit event atomically. Corrections must be new entries with an
explicit link to an earlier posted entry. Reversals must be new balanced entries
with exact opposite lines and may reverse a given posted entry only once. Never
rewrite or delete a posted entry to correct accounting history. Period closing
must lock the period and reject further posting; re-opening requires a distinct
authorized audited operation. Step 4G implements only the domain preflight,
not posting, correction, reversal execution or period closing.

## PostgreSQL and encrypted SQLite requirements

PostgreSQL should use composite keys/foreign keys `(firm_id, company_id, id)`
throughout to make cross-company references fail at the database boundary.
Journal creation/version changes and their audit records belong in one
transaction. The transaction must derive actor and firm from a real server
session, lock active firm membership, explicit company membership, company
archive state, accounting period and any source records being referenced, then
validate expected versions and write the journal and append-only audit. Database
constraints should enforce unique account codes within a company, unique line
IDs within an entry, unique external source references, positive versions,
integer cents, account/period scope, and unique reversal links. Posting/audit
immutability also requires restricted database roles; triggers alone do not
protect against the schema owner.

A future encrypted SQLite adapter should use the same normalized tables,
columns, IDs, version and constraint semantics, with SQLite foreign keys enabled
on every connection. It must place the ledger, local authorization lease,
period state, source snapshots and immutable audit in the same encrypted
transaction boundary. Encryption, key recovery, multi-user isolation, crash
recovery and local revocation policy remain separate prerequisites. No sync or
offline authorization protocol is defined here.

Step 4H/4I policies and the full, non-executable migration 009 proposal are
documented in [company ledger policies](./COMPANY_LEDGER_POLICIES.md),
[approved decisions](./COMPANY_LEDGER_DECISIONS.md), and
[migration schema proposal](./MIGRATION_009_SCHEMA_PROPOSAL.md). Core defaults
have user approval, but unresolved chart, fiscal, amount, audit, import and
opening-evidence choices still block executable migration and posting.
Migrations 001–008 remain unchanged.

## Evidence and QuickBooks boundaries

The Step 4F evidence contract can consume canonical ledger entries or
transaction references by their stable IDs, versions and company scope. A future
provider must load and lock source records in the same transaction as evidence
provisioning and review decisions; recompute the fingerprint from persisted
facts; and audit the evidence snapshot. The current validator does not do that.

QuickBooks must remain an external source, not a second implicit ledger. Future
integration needs a company-owned mapping from the external realm/account and
transaction identity to a local ledger reference, with `SyncToken` or equivalent
external version, import timestamp and reconciliation status. Sandbox and
production realms must be distinct. Until a source-of-truth and conflict policy
is approved, QuickBooks records are external references only and must not be
silently imported, overwritten, or posted from this contract.

## Existing models and limitations

- `shared/accounting.ts` is the current report engine. Its account and journal
  types are intentionally unscoped demo/reporting shapes; the new contract uses
  the same account classes, date rules and integer cents without changing demo
  calculations.
- `shared/demoBooks.ts` and `shared/demoJournalEntries.ts` are fictional demo
  books and draft workflows, not authoritative firm-owned records.
- `server/transactionRegistry.ts` lists server-resolved demo fixtures, demo
  manual entries and demo payments only. It excludes browser-only edits and
  QuickBooks and has no firm/company ledger ownership or source version model.
- `firm_clients` and membership tables establish firm/company ownership and
  access, but do not yet contain a chart of accounts, authoritative source
  transactions, journals or periods.

## Phased roadmap

1. **4G — Domain foundation (this step):** agree on shared scoped record shapes
   and validate fictional balanced drafts; no persistence or posting.
2. **4H — Accounting policy and schema design:** document proposed policies
   and migration design; no migration or persistence implementation.
3. **4I — Final policy/schema proposal:** record approved defaults, remaining
   decisions, schema proposal and disposable PostgreSQL plan.
4. **4J — Isolated ledger schema:** migration 009 and required PostgreSQL test
   coverage are implemented, but actual PostgreSQL verification is pending
   until the disposable CI job runs. No storage adapter, route or UI is
   connected; financial posting is not enabled.
5. **4K — Trusted evidence provisioning:** resolve provider-owned source rows,
   lock and fingerprint current evidence in the decision transaction, persist
   provenance/audit, and require PostgreSQL CI without skips.
6. **4L — Explicit API integration review:** separately authorize real-session
   routes and CSRF behavior; add route tests. Do not mix Demo Mode or QuickBooks
   routes into the new adapter.
7. **Later desktop work:** implement encrypted SQLite parity and device
   authorization/recovery before considering any offline access. Synchronization
   and conflict handling require a separately approved protocol.
