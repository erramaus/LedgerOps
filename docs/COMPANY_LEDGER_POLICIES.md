# Company ledger policies and migration 009 design

Status: **approved defaults plus an isolated Migration 009 implementation**.
The migration remains disconnected from API routes and posting workflows and
requires PostgreSQL CI verification before it can be considered verified. See
[Step 4I decisions](./COMPANY_LEDGER_DECISIONS.md) for user-approved policies
and unresolved approvals.

## 1. Architecture and ownership

Use one normalized double-entry engine for both Business and Bookkeeper modes.
`firms.account_type` continues to control product setup and company limits; it
does not select a different ledger, accounting basis or set of calculations.
Each ledger belongs to a `firm_clients` company. Every ledger row carries
`firm_id` and `company_id`, and child references use composite foreign keys so
an account, period, journal, line, reference or audit event cannot point across
companies even if a caller supplies another company's identifier.

This is a new authoritative company ledger. LedgerOps is the proposed local
source of truth for new ledger entries; QuickBooks remains an external,
read-only-first integration. Do not silently adopt the existing demo books or
current QuickBooks connection as an opening balance. Existing Demo Mode,
QuickBooks Sandbox and migrations 001–008 remain unchanged.

IDs are generated once as UUIDs by the trusted server, remain stable for the
record's lifetime, and are never re-keyed on edits or sync. Versions are
positive monotonic integers incremented by each accepted change. Every update
requires an expected version; a mismatch is a conflict, never last-write-wins.
An offline operation/idempotency protocol remains undefined and is not implied
by the presence of IDs or versions.

## 2. Approved policy defaults

### Chart of accounts

- Each company has its own chart. Account code uniqueness is per company after
  trim/case normalization; the same code in another company is unrelated.
- Recommended initial setup is a standard small-business chart template copied
  into each company and customizable before posting. Template versioning,
  default codes and customization restrictions still require approval; account
  IDs remain company-owned and stable after creation.
- Account identity, code, accounting class and normal balance are stable after
  the account has been used by a posted journal. Accounts may be deactivated,
  not deleted, when referenced. A new account or a separately audited
  reclassification is required to correct a used account.
- Account classes reuse `AccountClass` from `shared/accounting.ts`: asset,
  liability, equity, income, cost of goods sold, expense, other income and
  other expense. Account type/subtype, tax treatment, cash-flow classification,
  contra-account behavior and allowed posting rules need an approved
  accounting policy; demo account metadata must not be copied as authoritative.
- Approved initial currency is USD with accrual accounting. Cash-basis reports
  may be considered later, but do not create a second posting ledger.
- All amounts are signed only through
  debit/credit sides, stored as nonnegative integer cents. No FX translation,
  fractional-cent posting or implicit rounding is allowed in the initial
  implementation. A different currency must be explicitly configured and
  reviewed before a company ledger is initialized.

### Journal entries and categorization

- A draft has at least two lines; each line has exactly one positive debit or
  credit amount in integer cents. Total debits must equal total credits, checked
  both in application logic and at posting time in the database transaction.
- Draft creation, edits and soft deletion (before posting only) require company
  authorization, expected version and an atomic audit event. Approved initial
  permissions allow owners and explicitly granted bookkeepers to post;
  `client_viewer` remains read-only. Drafting and posting are separate actions.
- Posting is a distinct, explicit operation. A draft can be edited; a posted
  entry cannot be updated or deleted. Posting validates all line accounts,
  company scope, date/period, current versions, references and balance under
  locks, then records actor, timestamp, version and audit atomically.
- Transaction categorization is an annotation or a proposed journal draft
  until an authorized owner or bookkeeper explicitly approves posting. It must not mutate an external
  source transaction or silently post. If categorization creates accounting
  impact, represent it as a balanced journal with source references, not as an
  unbalanced edit to a transaction row.
- Any correction to a posted record is a new adjusting or reversing journal.
  The original remains unchanged and is linked from the new entry. A reversal
  exactly swaps each original line's debit and credit, uses the reversing date
  and open period, and can occur only once per original. An adjustment may
  correct selected effects but must cite the original and a reason. Voids,
  deletion, backdating, and silent source replacement are prohibited.

### Periods and historical corrections

- Periods are company-owned calendar months with stable `YYYY-MM` keys. A
  calendar fiscal year is the default, with a configurable fiscal-year start
  month per company. Each
  period is `open`, `closed` or `locked`; the date range is derived, not supplied
  by a client.
- `open` permits authorized draft/post operations. `closed` prevents new posts
  by default; a separately authorized and audited reopen is required before
  posting. `locked` is final and cannot be reopened through ordinary
  application operations; exceptional lock release requires a separately
  approved privileged break-glass process. Reopening a closed period is
  owner-only, reason-required and audited. Corrections to a locked period are
  posted as adjustments in the current open period and linked to the historical
  entry.
- Close/lock operations must check outstanding review/reconciliation policy,
  capture an immutable close event, and serialize against posting by locking
  the period row in the same transaction. Reopening must record actor, reason,
  prior/new state, version and timestamp.
- Closing is blocked while any draft journals remain; drafts must be posted or
  soft-deleted first. Ledger history and audit events are retained indefinitely
  with no application-level deletion.
- The policy does not yet define 4-4-5 calendars, adjustment periods or tax
  filing locks.

### Audit and historical retention

- Record all create, edit, post, reverse, adjust, period close/reopen/lock,
  account activation/deactivation and external-reference changes. Each event
  identifies firm/company, entity, action, actor, timestamp, previous/resulting
  version, reason, and relevant before/after fields or canonical hashes.
- Audit rows are append-only, with update/delete/truncate denied by triggers.
  Journal posting history is retained even if the source
  account, user membership or company is later inactive. Foreign keys should
  prevent deletion of referenced records; company archival is a status change,
  not cascading erasure.
- Do not put credentials, access tokens, bank account numbers, full source
  payloads or unnecessary personal data in audit JSON. Store only approved
  accounting facts, identifiers, versions and hashes. Retention period,
  legal holds, privacy redaction and export requirements need owner/legal
  approval.
- The database schema owner can bypass triggers. Production needs least-
  privilege writer roles, separate migration ownership, backup/restore controls
  and audited administrative access; append-only triggers alone are not a
  tamper-proof guarantee.

## 3. QuickBooks boundary

QuickBooks remains an external system, not an automatically competing local
ledger. The approved initial posture is a LedgerOps company ledger with a
separately authenticated, read-only-first QuickBooks reference integration and
no automatic write-back. Existing routes require real authentication and retain
the current Sandbox restriction. This design imports nothing and changes no
OAuth, API or QuickBooks behavior.

If integration is approved later:

1. LedgerOps is authoritative for entries created in the new ledger.
   QuickBooks-origin records remain external references until a future,
   separately approved import/source-of-truth policy defines otherwise. Do not
   infer authority from account type or connection state.
2. Keep external records as source snapshots/references, distinct from local
   journal entries. A reference records provider, environment, realm/company
   identity, entity type, external ID, source version (`SyncToken` or
   equivalent), retrieval time and local mapping. Never store OAuth secrets in
   the ledger.
3. Sandbox and production are separate environments and cannot share realm
   mappings. Sandbox records are test data and never authoritative financial
   evidence for production.
4. An import is idempotent on provider + environment + realm + entity type +
   external ID. A changed external version creates a conflict/review event; it
   must not overwrite a posted local entry or silently produce a second
   posting.
5. Initial integration should be read-only. Any future write-back requires a
   separate authenticated QuickBooks operation, permissions, current
   `SyncToken` precondition and explicit audit; it is not an offline queue.

Import identity, opening-source mapping, duplicate resolution, update/delete
handling and any write-back policy remain unresolved; read-only-first approval
does not authorize an importer or write-back operation.

## 4. Offline drafts and synchronization

The same domain and record shapes may be implemented by PostgreSQL and a future
encrypted SQLite adapter. Approved current policy is **no offline ledger
operations**. The previously proposed future draft-only allowance is not yet
approved and would require separate security and synchronization approval.

- Offline access requires a separately approved device identity, signed scoped
  authorization lease, expiry/revocation policy, local user isolation, key
  recovery, encrypted WAL/journal/temp handling and crash-tested backups.
- A future proposal may allow only unposted drafts to be created or edited
  offline, and only within a
  cached, open period and cached chart with a valid authorization lease.
  Posting, period close/reopen/lock, QuickBooks operations and review decisions
  requiring fresh cloud evidence remain online-only.
- Synchronization must submit stable IDs, base versions and operation IDs.
  Server compares versions and current permissions; mismatch or revocation is
  a conflict for explicit user resolution, never automatic overwrite or
  last-write-wins. Audit captures both local operation time and server receipt
  time. Offline data is not authoritative until cloud acceptance.
- No local posting, sync queue, conflict resolver or offline permissions are
  implemented in Step 4H.

## 5. Migration 009 implementation boundaries

Migration 009 is registered at
[`server/migrations/009_company_ledger.ts`](../server/migrations/009_company_ledger.ts);
its PostgreSQL verification remains pending. Design history and follow-up
scenarios are in
[MIGRATION_009_SCHEMA_PROPOSAL.md](./MIGRATION_009_SCHEMA_PROPOSAL.md). Use UUID
primary keys and composite uniqueness `(firm_id, company_id, id)` on every
entity table. Anchor every ownership FK at `firm_clients(firm_id, id)`. Keep
constraints company-scoped; do not rely on frontend company IDs or a global
account/journal ID alone.

### `company_ledger_accounts`

Implemented columns include:

- `firm_id uuid NOT NULL`, `company_id uuid NOT NULL`, `id uuid NOT NULL`
- `code text NOT NULL`, generated `normalized_code`, `name text NOT NULL`
- `account_class text NOT NULL`, optional approved `account_type`/`subtype`
- `status text NOT NULL CHECK (status IN ('active','inactive'))`
- `version integer NOT NULL CHECK (version > 0)`
- `created_at`, `updated_at timestamptz NOT NULL`, `created_by uuid NOT NULL`
- `PRIMARY KEY (firm_id, company_id, id)`
- `FOREIGN KEY (firm_id, company_id) REFERENCES firm_clients(firm_id, id)
  ON DELETE RESTRICT`
- `UNIQUE (firm_id, company_id, normalized_code)`

Index active account lookups by `(firm_id, company_id, status, normalized_code)`.
Do not delete accounts referenced by lines.

### `company_accounting_periods`

Implemented columns include:

- `firm_id`, `company_id`, `period_key text` (`YYYY-MM`), start and end dates
- `status text NOT NULL CHECK (status IN ('open','closed','locked'))`
- `version integer NOT NULL CHECK (version > 0)`, `opened_at`, `closed_at`,
  `locked_at`, `updated_at`, `updated_by`, and a transition reason
- `PRIMARY KEY (firm_id, company_id, period_key)`
- Same company ownership FK, `ON DELETE RESTRICT`
- Check `period_key` format; derive first/last dates from calendar-month rules.
  Fiscal-year settings live in `company_ledger_settings`.

### `company_journal_entries`

Implemented columns include:

- `firm_id`, `company_id`, `id uuid`, `period_key text`, `entry_date date`
- `memo text`, `status CHECK ('draft','posted','deleted')`, `entry_kind CHECK
  ('manual','opening','reversal','adjustment')`
- `version integer CHECK (version > 0)`, `created_at`, `updated_at`,
  `created_by`, `updated_by`, nullable `posted_at`, `posted_by`
- soft-delete actor/time/reason and opening evidence fingerprint/owner approval
- nullable `reversal_of_entry_id` and `adjustment_of_entry_id`
- `PRIMARY KEY (firm_id, company_id, id)`
- Composite FK to period `(firm_id, company_id, period_key)` and company
  ownership FK, all restrictive on delete
- Self-FKs `(firm_id, company_id, reversal_of_entry_id)` and
  `(firm_id, company_id, adjustment_of_entry_id)` to the same table
- Partial unique index on `(firm_id, company_id, reversal_of_entry_id)` where
  reversal link is not null, preventing more than one reversal per entry.
- Index `(firm_id, company_id, entry_date, id)` and
  `(firm_id, company_id, period_key, status, entry_date)`.

Draft updates use expected version and row lock. Once posted, a trigger rejects
updates/deletes to header and lines. Posting checks period state and account
status while holding locks and enforces at least two lines, equal
debit/credit sums, and a $1-billion maximum (100,000,000,000 cents). A simple
row CHECK cannot enforce cross-line balance.

### `company_journal_lines`

Implemented columns include:

- `firm_id`, `company_id`, `entry_id uuid`, `line_id uuid`, `line_number int`
- `account_id uuid`, `debit_cents bigint NOT NULL`, `credit_cents bigint NOT NULL`
- `memo text`, `created_at timestamptz NOT NULL`
- `PRIMARY KEY (firm_id, company_id, entry_id, line_id)`
- Unique `(firm_id, company_id, entry_id, line_number)`
- Composite FK to entry and account, both constrained to the same firm/company
- Checks: amounts are nonnegative; exactly one side is positive; each amount
  fits the approved maximum; line number positive.
- Index `(firm_id, company_id, account_id, entry_id)`.

Integer-cent amounts avoid binary floating point. The database and shared
domain contract enforce the approved maximum of 100,000,000,000 cents.

### `company_transaction_references`

Implemented columns include:

- `firm_id`, `company_id`, `id uuid`, `entry_id uuid`
- `source` (`internal`, `quickbooks-sandbox`, `quickbooks-production`),
  optional `source_realm_id`, `source_entity_type`, `source_record_id`,
  `source_version`, `retrieved_at`, optional `source_fingerprint`
- `created_at`, `created_by`; optional `source_fingerprint`
- Composite FK to journal entry and company, `ON DELETE RESTRICT`
- Partial unique indexes identify snapshots by company, source, realm, entity,
  source record and source version.
- Index `(firm_id, company_id, entry_id)` and external identity lookup.

Do not store raw QuickBooks payloads or credentials here. Reference uniqueness,
realm ownership and mapping history need a settled import policy.

### `company_ledger_audit`

Implemented append-only event table:

- `event_id uuid PRIMARY KEY`, `firm_id`, `company_id`
- `record_type`, `record_id`, `action`, `actor_id`
- nullable `previous_version`, required `resulting_version`
- `created_at`, transaction ID and safe `details jsonb`
- Composite company FK and actor membership FK. Actor FK must preserve history
  after membership revocation (membership rows are status-revoked, not deleted).
- Unique `(firm_id, company_id, record_type, record_id, resulting_version)`.
- Index `(firm_id, company_id, record_type, record_id, occurred_at, event_id)`
  and `(firm_id, company_id, actor_id, occurred_at)`.

Reject UPDATE, DELETE and TRUNCATE using triggers. A deferred constraint
trigger requires matching audit and entity changes to commit or roll back
together. The application still needs least-privilege DB roles and must verify
these rules with disposable PostgreSQL; schema owners can bypass triggers.

## 6. Review evidence source

Authoritative review evidence should be derived only from persisted
company-owned ledger accounts, posted journal entries/lines, and verified
source references loaded under the same authorization and transaction as the
decision. Drafts are not authoritative. The provider should lock/re-read each
source row, capture source IDs and versions, hash canonical facts, and persist
provenance plus an append-only provisioning event. The decision transaction
must reject if any source version/fingerprint changed or the company is
archived.

QuickBooks-origin evidence can be considered only after explicit realm mapping,
environment separation, source-of-truth approval and a fresh server-authenticated
read. Browser findings, Demo Mode fixtures, legacy review history and unverified
offline copies are never authoritative review evidence.

## 7. Decisions still open before broader implementation

User-approved defaults are listed in `COMPANY_LEDGER_DECISIONS.md`. Before
production adapter or posting integration, still resolve:

1. Account subtype taxonomy, code template, tax treatment, cash-flow mapping,
   standard template versioning and reclassification behavior.
2. 4-4-5/fiscal adjustment periods, exact close checklist and privileged
   locked-period break-glass policy.
3. Legal holds, privacy rules, export and administrative tamper-response
   requirements. Indefinite retention and no application-level deletion are
   already approved.
4. QuickBooks import identity, changed/deleted record handling, external
   mapping history and whether write-back is ever permitted.
5. Trusted opening-evidence source, cutover reconciliation and migration
   procedure. The current schema only requires an evidence fingerprint and
   active-owner approval; it cannot verify their provenance.
6. Whether any future offline draft capability is desired, and its authorization
   lease, device recovery and conflict-resolution policy.

## 8. Implementation gates

1. Resolve the remaining production policies above and freeze the ledger
   source-of-truth boundary.
2. Verify migration 009 compatibility, constraints, triggers and rollback
   against disposable PostgreSQL in required CI. Local PostgreSQL verification
   is pending.
3. Implement the isolated PostgreSQL storage adapter with fake data and
   authenticated server context. Keep routes/UI disconnected.
4. Implement trusted review-evidence provisioning against posted ledger
   tables and test freshness in the same decision transaction.
5. Separately approve route integration. Do not connect Demo Mode, QuickBooks
   Sandbox or production QuickBooks writes to this work by implication.
6. Only after encryption, device authorization and recovery are independently
   verified, plan SQLite parity. Synchronization needs a separately reviewed
   protocol and is not part of migration 009.
