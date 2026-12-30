# Migration 009 company ledger schema proposal

**Schema design reference.** Migration 009 is implemented separately in
`server/migrations/009_company_ledger.ts`, remains disconnected from routes,
and must pass required PostgreSQL CI before verification can be claimed.
This proposal follows the approved decisions in
[COMPANY_LEDGER_DECISIONS.md](./COMPANY_LEDGER_DECISIONS.md). It is not
ready for production use until the PostgreSQL integration plan below passes
and authorization, posting, operational, and accounting policies are separately
implemented and approved.

The schema SQL below is the original design reference, not a second executable
migration. The registered migration is authoritative. It enforces
company-scoped composite keys, active-owner or explicitly granted-bookkeeper
writes, audited optimistic versions, USD/accrual settings, calendar-month
periods, integer-cent double-entry posting, the approved $1 billion maximum
per journal, closed-period draft restrictions, period locking/reopening,
soft deletion of drafts, exact reversals, append-only audit, and immutable
external-reference snapshots. The local environment has no disposable
PostgreSQL service, so integration verification remains pending.

```sql
-- Company-owned ledger settings. Account type (Business/Bookkeeper) does not
-- change the ledger engine.
CREATE TABLE company_ledger_settings (
  firm_id uuid NOT NULL,
  company_id uuid NOT NULL,
  currency char(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  accounting_basis text NOT NULL DEFAULT 'accrual'
    CHECK (accounting_basis = 'accrual'),
  fiscal_year_start_month smallint NOT NULL DEFAULT 1
    CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (firm_id, company_id),
  FOREIGN KEY (firm_id, company_id)
    REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, created_by)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, updated_by)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT
);

-- One chart of accounts per company; normalized code is database-derived.
CREATE TABLE company_ledger_accounts (
  firm_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL,
  code text NOT NULL CHECK (length(btrim(code)) BETWEEN 1 AND 40),
  normalized_code text GENERATED ALWAYS AS (lower(btrim(code))) STORED,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  account_class text NOT NULL CHECK (account_class IN (
    'asset','liability','equity','income','cogs','expense',
    'other_income','other_expense'
  )),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (firm_id, company_id, id),
  UNIQUE (firm_id, company_id, normalized_code),
  FOREIGN KEY (firm_id, company_id)
    REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, created_by)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, updated_by)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT
);
CREATE INDEX company_ledger_accounts_active
  ON company_ledger_accounts(firm_id, company_id, normalized_code)
  WHERE status = 'active';

-- Calendar-month periods; fiscal grouping is derived from settings.
CREATE TABLE company_accounting_periods (
  firm_id uuid NOT NULL,
  company_id uuid NOT NULL,
  period_key text NOT NULL CHECK (period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  period_start date NOT NULL,
  period_end date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','locked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  locked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  PRIMARY KEY (firm_id, company_id, period_key),
  UNIQUE (firm_id, company_id, period_start),
  FOREIGN KEY (firm_id, company_id)
    REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, updated_by)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
  CHECK (period_start = date_trunc('month', period_start)::date),
  CHECK (period_end = (period_start + interval '1 month - 1 day')::date),
  CHECK (period_key = to_char(period_start, 'YYYY-MM')),
  CHECK ((status = 'open' AND closed_at IS NULL AND locked_at IS NULL)
      OR (status = 'closed' AND closed_at IS NOT NULL AND locked_at IS NULL)
      OR (status = 'locked' AND locked_at IS NOT NULL))
);
CREATE INDEX company_accounting_periods_status
  ON company_accounting_periods(firm_id, company_id, status, period_start);

CREATE TABLE company_journal_entries (
  firm_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL,
  period_key text NOT NULL,
  entry_date date NOT NULL,
  memo text NOT NULL CHECK (length(btrim(memo)) BETWEEN 1 AND 2000),
  entry_kind text NOT NULL CHECK (entry_kind IN (
    'manual','opening','reversal','adjustment'
  )),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','deleted')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  reversal_of_entry_id uuid,
  adjustment_of_entry_id uuid,
  adjustment_reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  posted_by uuid,
  posted_at timestamptz,
  PRIMARY KEY (firm_id, company_id, id),
  FOREIGN KEY (firm_id, company_id)
    REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, company_id, period_key)
    REFERENCES company_accounting_periods(firm_id, company_id, period_key)
    ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, created_by)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, posted_by)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, company_id, reversal_of_entry_id)
    REFERENCES company_journal_entries(firm_id, company_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, company_id, adjustment_of_entry_id)
    REFERENCES company_journal_entries(firm_id, company_id, id) ON DELETE RESTRICT,
  CHECK (period_key = to_char(entry_date, 'YYYY-MM')),
  CHECK (NOT (reversal_of_entry_id IS NOT NULL AND adjustment_of_entry_id IS NOT NULL)),
  CHECK ((entry_kind = 'reversal') = (reversal_of_entry_id IS NOT NULL)),
  CHECK ((entry_kind = 'adjustment') = (adjustment_of_entry_id IS NOT NULL)),
  CHECK (entry_kind <> 'adjustment'
      OR (adjustment_reason IS NOT NULL AND length(btrim(adjustment_reason)) > 0)),
  CHECK ((status = 'draft' AND posted_at IS NULL AND posted_by IS NULL)
      OR (status = 'posted' AND posted_at IS NOT NULL AND posted_by IS NOT NULL))
);
CREATE UNIQUE INDEX company_journal_one_opening_entry
  ON company_journal_entries(firm_id, company_id)
  WHERE entry_kind = 'opening';
CREATE UNIQUE INDEX company_journal_one_reversal
  ON company_journal_entries(firm_id, company_id, reversal_of_entry_id)
  WHERE reversal_of_entry_id IS NOT NULL;
CREATE INDEX company_journal_by_date
  ON company_journal_entries(firm_id, company_id, entry_date, id);
CREATE INDEX company_journal_by_period
  ON company_journal_entries(firm_id, company_id, period_key, status, entry_date);

CREATE TABLE company_journal_lines (
  firm_id uuid NOT NULL,
  company_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  line_id uuid NOT NULL,
  line_number integer NOT NULL CHECK (line_number > 0),
  account_id uuid NOT NULL,
  debit_cents bigint NOT NULL CHECK (debit_cents >= 0),
  credit_cents bigint NOT NULL CHECK (credit_cents >= 0),
  memo text NOT NULL DEFAULT '' CHECK (length(memo) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (firm_id, company_id, entry_id, line_id),
  UNIQUE (firm_id, company_id, entry_id, line_number),
  FOREIGN KEY (firm_id, company_id, entry_id)
    REFERENCES company_journal_entries(firm_id, company_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, company_id, account_id)
    REFERENCES company_ledger_accounts(firm_id, company_id, id) ON DELETE RESTRICT,
  CHECK ((debit_cents > 0 AND credit_cents = 0)
      OR (credit_cents > 0 AND debit_cents = 0))
);
CREATE INDEX company_journal_lines_by_account
  ON company_journal_lines(firm_id, company_id, account_id, entry_id);

-- Immutable external-source snapshots. Different source versions are separate
-- rows; a changed snapshot never overwrites the prior observation.
CREATE TABLE company_transaction_references (
  firm_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL,
  entry_id uuid,
  provider text NOT NULL CHECK (provider IN ('internal','quickbooks')),
  environment text NOT NULL CHECK (environment IN ('internal','sandbox','production')),
  realm_id text,
  entity_type text NOT NULL CHECK (length(btrim(entity_type)) BETWEEN 1 AND 80),
  external_id text NOT NULL CHECK (length(btrim(external_id)) BETWEEN 1 AND 300),
  source_version text NOT NULL CHECK (length(btrim(source_version)) BETWEEN 1 AND 200),
  retrieved_at timestamptz NOT NULL,
  source_fingerprint char(64),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (firm_id, company_id, id),
  FOREIGN KEY (firm_id, company_id)
    REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, company_id, entry_id)
    REFERENCES company_journal_entries(firm_id, company_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, created_by)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
  CHECK ((provider = 'internal' AND environment = 'internal' AND realm_id IS NULL)
      OR (provider = 'quickbooks' AND environment IN ('sandbox','production')
          AND realm_id IS NOT NULL AND length(btrim(realm_id)) BETWEEN 1 AND 200)),
  CHECK (source_fingerprint IS NULL OR source_fingerprint ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX company_transaction_reference_qb_version
  ON company_transaction_references(
    firm_id, company_id, environment, realm_id, entity_type, external_id, source_version
  ) WHERE provider = 'quickbooks';
CREATE UNIQUE INDEX company_transaction_reference_internal_version
  ON company_transaction_references(firm_id, company_id, entity_type, external_id, source_version)
  WHERE provider = 'internal';
CREATE INDEX company_transaction_references_by_entry
  ON company_transaction_references(firm_id, company_id, entry_id);
CREATE INDEX company_transaction_references_by_source
  ON company_transaction_references(
    firm_id, company_id, provider, environment, realm_id, entity_type, external_id, retrieved_at
  );

-- Generic immutable audit. Record identity is text because period keys are not
-- UUIDs; the entity writes and event insert must share a transaction.
CREATE TABLE company_ledger_audit (
  event_id uuid PRIMARY KEY,
  firm_id uuid NOT NULL,
  company_id uuid NOT NULL,
  record_type text NOT NULL CHECK (record_type IN (
    'settings','account','period','journal-entry','transaction-reference'
  )),
  record_id text NOT NULL CHECK (length(btrim(record_id)) BETWEEN 1 AND 300),
  action text NOT NULL CHECK (action IN (
    'settings.update','account.create','account.update','account.deactivate',
    'period.open','period.close','period.reopen','period.lock',
    'journal.draft','journal.update','journal.delete-draft','journal.post',
    'journal.reverse','journal.adjust','transaction-reference.observe',
    'transaction-reference.link'
  )),
  actor_id uuid NOT NULL,
  previous_version integer,
  resulting_version integer NOT NULL CHECK (resulting_version > 0),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  reason text CHECK (reason IS NULL OR length(reason) <= 2000),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  FOREIGN KEY (firm_id, company_id)
    REFERENCES firm_clients(firm_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (firm_id, actor_id)
    REFERENCES firm_memberships(firm_id, user_id) ON DELETE RESTRICT,
  CHECK (previous_version IS NULL OR previous_version > 0),
  CHECK (previous_version IS NULL OR resulting_version = previous_version + 1)
);
CREATE INDEX company_ledger_audit_record_history
  ON company_ledger_audit(firm_id, company_id, record_type, record_id, occurred_at, event_id);
CREATE INDEX company_ledger_audit_actor_history
  ON company_ledger_audit(firm_id, company_id, actor_id, occurred_at);

-- Required trigger behavior; concrete trigger functions must be implemented
-- and integration-tested before this proposal can become executable:
-- 1. Versioned settings/account/period/journal updates require NEW.version =
--    OLD.version + 1. Writers still use `WHERE version = expected_version`
--    and verify exactly one row changed. Database time supplies updated_at;
--    actors and timestamps are not accepted from an untrusted client.
-- 2. Account code/class/identity cannot change after any posted line references
--    it; referenced accounts cannot be deleted.
-- 3. Journal draft lines can change only while their locked parent is draft.
--    Posted headers and lines reject UPDATE/DELETE. Posting locks the period,
--    verifies it is open, locks all accounts/source references, and sets
--    posted_by/posted_at.
-- 4. Deferred constraint triggers on posted header and line changes require at
--    least two lines, each line to reference an active same-company account,
--    and SUM(debit_cents) = SUM(credit_cents). Posting and concurrent period
--    close serialize on the same period row.
-- 5. Reversal posting requires exact opposite lines to one posted same-company
--    entry; the unique reversal index permits at most one. Adjustments require
--    a posted same-company target and reason.
-- 6. Period status transitions are constrained to open->closed,
--    closed->open (owner-only, reason and audit in the application transaction),
--    and open/closed->locked. Locked is terminal in ordinary application code.
--    Closing is blocked while drafts remain; they must be posted or soft-deleted.
-- 7. Audit rejects UPDATE, DELETE and TRUNCATE; application roles receive
--    INSERT/SELECT only. Every write and its audit event commit atomically.
--    Migration-owner and break-glass access is separate and audited.
-- 8. Audit INSERT validates that (record_type, record_id) resolves to the
--    corresponding same-company settings/account/period/journal/reference row.
--    It is inserted after the target mutation in the same transaction. Audit
--    events survive membership revocation because membership rows are revoked,
--    not deleted.
-- 9. External-reference snapshot rows are append-only. A changed provider
--    source_version inserts a new snapshot row; no row is updated in place.
```

## PostgreSQL integration scenarios (fictional data only)

These are the broader PostgreSQL verification scenarios for future adapter and
production integration work. The isolated Migration 009 CI suite currently
requires the focused migration, ownership, authorization, concurrency, audit,
balance, period and reversal tests named in the workflow report gate; the other
scenarios below remain explicit follow-up coverage and must be completed before
production integration:

1. Apply migration 009 to an empty schema and an 001–008 populated schema;
   verify all prior records/checksums are unchanged, repeat application is
   idempotent, and a forced conflict rolls back the complete migration.
2. Create two firms and multiple companies; prove every composite FK rejects
   cross-firm and cross-company accounts, periods, journal lines, references,
   adjustments and audit actors.
3. Enforce account code normalization/uniqueness per company, valid account
   classes, inactive-account restrictions, nondeletable referenced accounts,
   and version increment/expected-version conflict behavior.
4. Accept fictional balanced multi-line journals; reject zero-line, one-line,
   unbalanced, fractional, negative, two-sided and overflow amounts. Verify
   deferred balance validation at transaction commit.
5. Race posting with period close; demonstrate exactly one serial order and no
   post after close/lock. Verify closed-period reopen requires owner, reason and
   audit; viewer/bookkeeper and locked-period attempts fail as policy defines.
6. Race two updates with the same expected version; exactly one succeeds.
   Inject audit failure and prove journal/header/lines/version all roll back.
7. Prove posted header and lines cannot update/delete; a draft can be edited
   with version increment and audit. Verify audit mutation rejection including
   truncate under the application role.
8. Post an exact reversal once; reject duplicate, partial, wrong-company,
   wrong-account and amount-mismatched reversals. Accept an adjustment only
   with a same-company posted target and reason. Preserve originals.
9. Verify opening-balance journal uniqueness and require the approved
   statement/reconciliation evidence contract before posting.
10. Store QuickBooks Sandbox and production references as distinct immutable
    snapshots; reject duplicate company/source/realm/entity/record/version
    snapshots. No network call, OAuth credential or write-back belongs in
    these storage tests.
11. Verify creation/edit/post/close/reopen/reference observation each produces
    complete company-scoped audit, and audit/record changes roll back together.
12. Run migration rollback and trigger tests with application and migration
    roles separated; explicitly test that the schema owner can bypass DB
    triggers so documentation does not overclaim tamper-proof history.

## Implementation limits and remaining gates

- The schema captures a per-company fiscal start month, but exact fiscal-year
  labels, fiscal adjustment periods and close checklist remain undefined.
- The database caps a journal at USD 1 billion (100,000,000,000 cents); future
  application interfaces must preserve exact integer cents within this cap.
- Account subtype, tax/cash-flow metadata, template, code renumbering and
  reclassification policies are not settled.
- Opening posting requires an evidence fingerprint and active-owner approval,
  but trusted evidence provisioning and source-record verification are not
  implemented. The current schema cannot establish that a supplied fingerprint
  came from an authoritative bank statement or reconciliation.
- External source mapping history and changed/deleted QuickBooks record
  semantics need a provider-specific policy. `realm_id` and source identifiers
  are opaque identifiers only, not proof of provider authorization.
- SQL enforces journal balancing and period/account/company locks at post time.
  The deferred audit trigger requires entity writes and matching audit rows in
  one transaction. These trigger and concurrency guarantees still need the
  required disposable-PostgreSQL run.
- Database membership triggers enforce active owner or active company-granted
  bookkeeper writes, but they do not authenticate the actor. Future application
  code must derive actor and firm from the live server session, not request
  claims, and perform authorization in the same transaction.
- Exact opening evidence, adjustment-period, legal retention/export, and
  locked-period break-glass policies remain implementation gates.
- Append-only triggers do not protect against a schema owner or compromised
  migration role. Least privilege, backups, audit exports and administrative
  access policy remain required.
