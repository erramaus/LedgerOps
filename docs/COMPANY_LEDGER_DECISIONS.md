# Company ledger decisions — Steps 4I–4J

This register records user-approved defaults separately from unresolved policy.
It does not authorize API integration, production financial posting, QuickBooks
imports, offline access or synchronization. Migration 009 defines an isolated
database schema only and remains pending disposable PostgreSQL verification.

## Approved by the user

| Area | Approved policy |
|---|---|
| Accounting basis | Accrual accounting initially. Cash-basis reports may be considered later; they are not a second posting ledger. |
| Currency | USD only initially. Multi-currency requires a future design and explicit approval. |
| Fiscal calendar | Calendar year by default; configurable fiscal-year start per company. 4-4-5 and adjustment periods remain unresolved. |
| Ledger engine | One shared company-scoped accounting engine for Business and Bookkeeper modes. |
| Posting permissions | Owner and explicitly granted bookkeeper may post; `client_viewer` remains read-only. Drafting and posting are separate operations. |
| Posted-entry corrections | Posted entries are immutable. Use linked reversal or adjusting entries; never overwrite. |
| Period reopening | Reopening a closed period is owner-only, requires a reason and audit. A locked period requires a separately approved privileged break-glass policy; ordinary reopening is prohibited. |
| Opening balances | Use a dated, balanced opening-balance journal backed by source statement/reconciliation evidence and owner approval. Do not copy Demo Mode data. |
| QuickBooks | External integration, read-only-first, no automatic write-back. No QuickBooks data is imported by this step. |
| Offline | No offline ledger operations now. Any future draft-only offline behavior requires separate security and synchronization approval. |
| Maximum journal total | USD 1,000,000,000 per journal (100,000,000,000 cents); totals are calculated with PostgreSQL `numeric` before comparing to the limit. |
| Period close | A period cannot close while it contains any draft journal. Drafts must be posted or marked deleted first. |
| Ledger and audit retention | Retain ledger records and audit history indefinitely. Application-level deletion is prohibited. |

## Unresolved before broader accounting implementation or posting

- Account subtype/code template, tax treatment, cash-flow mapping and
  reclassification constraints.
- 4-4-5 or adjustment periods, exact close checklist, and locked-period
  break-glass process.
- Exact audit export, privacy and administrative tamper-response procedures.
- QuickBooks external identity, import/update/delete history, conflict policy,
  source-of-truth exceptions and any possible write-back.
- Exact opening-balance evidence package, cutover reconciliation and migration
  procedure.
- Whether offline draft capability will ever be allowed; if so, lease duration,
  device recovery and conflict-resolution controls.

These unresolved items are outside the initial schema's supported behavior and
must be resolved before the corresponding features or production posting are
implemented. Migration 009 is isolated from production routes and still
requires PostgreSQL CI verification. Migrations 001–008 are unchanged.
