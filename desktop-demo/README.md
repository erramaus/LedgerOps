# Isolated desktop demo foundation

This is a small **in-process**, fictional-data-only service, not an HTTP API,
Electron shell, authenticated service, or production bookkeeping backend. It
imports the existing hardcoded demo books and reporting calculations. A new
service instance starts with fresh in-memory state. It accepts bounded free-text
fictional journal descriptions and questions: users must never enter real data.
It accepts no database connection, environment settings, paths, URLs or credentials
as configuration or operations.
It exposes five demo companies, their fixture ledgers, and calculated reports
for supported fixture periods. Unknown commands, extra fields and non-demo
companies are rejected. There are no QuickBooks or production routes.

Run `npx tsc --project desktop-demo/tsconfig.json` and
`npx vitest run test-support/desktopDemo.test.ts test-support/desktopDemoWorkflows.test.ts`
from the repository root.

## Workflow foundation and screen readiness

The service is not connected to React; **no screen is ready to use it without
an adapter and contract tests**. Dashboard/Clients and Reports have fixture and
report reads; Transactions has fictional list and review-only category
annotations; Accountant Tools has validated journal drafts; Reconcile has
August fixture-based manual calculation drafts; Month End has a calculated
checklist and separate progress marks; Client Requests supports draft creation
and limited status changes; Bookkeeping Review has transaction-attention
findings and versioned decisions.

These are deliberately narrower than the web screens. ABC transaction rows
come from reconciliation fixtures and begin with synthetic "Needs Review"
annotations; they are not the web transaction list. Category edits do not
change the ledger, reports, reconciliations or month-end facts. Journal drafts
cannot be posted. Reconciliation drafts cannot be completed, do not implement
statement matching or previous-period checks, and are not month-end evidence.
Checklist marks are not signoffs and cannot close a month. Request completion,
messages, documents, activity history and seeded web requests are unavailable.
Findings cover only these transaction attention flags, not the web review
queue. Receivables, Payables, Inbox, automation, payments, settings and the
remaining existing workflow operations still depend on web APIs or further
contracts. No UI should label these partial operations as complete bookkeeping.

## Future Electron boundary

A future adapter must define explicitly scoped operations,
validate inputs and sender/frame identity on the privileged side, return only
serializable data, and expose narrowly named preload methods via
`contextBridge`. Do not expose generic IPC, filesystem, network, SQL, shell,
or authentication APIs. Use a sandboxed renderer, context isolation, no Node
integration, restricted navigation/permissions and a deny-by-default network
policy. Do not mount the production server or development bypass.

The command allowlist prevents these operations *through this interface*;
it is not an OS sandbox and does not prevent arbitrary code in a compromised
host process from accessing the network, filesystem or other modules.
Electron isolation and OS-level controls must be implemented and tested before
making broader security claims. No real data may be entered or stored. There
is no persistence, offline authentication, authorization, encrypted storage,
synchronization or backup. This is not a production-ready desktop backend.

The proposed [shared accounting workflow contracts](../docs/DESKTOP_ACCOUNTING_CONTRACTS.md)
are not connected to this service. Its annotations, drafts and marks do not
provide the contracts' authorization, atomic audit or authoritative evidence.
