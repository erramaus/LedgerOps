# Development accounting workspace

This development-only workspace has two separate sources:

- **Fictional Preview** is in memory. It does not survive a reload, and its
  history is not a durable audit trail.
- **Connected PostgreSQL** uses a separate local database and a real local
  Keycloak OIDC login. Journal drafts and audit events persist. Only fictional
  data is permitted. Posting is disabled and QuickBooks is not connected.

  The **Accounts** tab can create and edit accounts, filter by number, name,
  description, type or status, and archive eligible accounts. Account numbers
  must start with a letter or digit and use at most 40 letters, digits or
  `.`, `_`, `:`, `-`. Names are required and unique within the company,
  case-insensitively; numbers are also unique, including archived accounts.
  Descriptions are optional. The two originally seeded accounts are protected
  system accounts. System accounts and accounts referenced by any journal line,
  including a soft-deleted draft, cannot be archived or have their number or
  type changed; their names and descriptions remain editable. Account changes
  are recorded atomically and the latest 100 are displayed in account history.
  Owners and bookkeepers with an active company grant can make changes;
  client viewers can only read. Preview changes are temporary.

  Under **Journal Drafts**, enter a date and description, choose an active
  account for each line, and add or remove lines as needed. Debits, credits
  and their difference are calculated in whole cents; drafts must balance and
  use an open period. Today's date is prefilled only when its period is open;
  otherwise choose a date explicitly. Draft dates may be changed only while
  both the original and destination periods are open; period and draft versions
  are checked on save. Optional references are entered manually (for example
  `JE-0001`), with at most 50 ASCII letters, numbers, periods, underscores,
  slashes or hyphens, beginning with a letter or number. References are
  case-insensitively unique per company and remain reserved for their original
  journal after changes or soft deletion. Optional line descriptions are saved.
  Drafts can be edited, validated, or soft-deleted
  with a reason; none of these actions posts a journal.

  **Journal History** searches references, journal descriptions and ISO dates across
  database pages. The separate journal audit search covers all available journal
  audit and validation events, including deleted drafts; results are newest first.
  Use **Load more audit events** to retrieve older results. Each request is limited
  to 50 events and uses the original microsecond timestamp and event ID as its
  cursor. New events appear on refresh; pagination is not a frozen snapshot.
  Each event labels its date and time, action, actor, journal reference,
  description and expandable change details. Changes show the previously
  recorded and updated values where available.
  New journal events retain the display name from the verified OIDC session, when
  available, alongside the user ID. Older events are not rewritten: if their
  actor is the currently authenticated user, the current verified session name
  is shown; otherwise they show **Unknown user** until a verifiable name is
  available in that event. A current name is not necessarily the historical name.
  Audit search includes these names as well as actor IDs.
  Older events may lack references, dates, or snapshots that were not recorded.
  Validation events are recorded only for checks made through the new connected
  workspace action; past checks and the legacy read-only API were not audited.

## Start the connected development environment

Requirements: Windows, Node.js and installed project dependencies, Docker
Desktop with a **local** daemon, the `postgres:18` container
`ledgerops-pg18-test` bound to `127.0.0.1:55432`, and the separate database
`ledgerops_workspace_dev` for Business mode. Bookkeeper mode creates the
separate `ledgerops_bookkeeper_dev` database. Ports 3001 and 5173 must be free;
the existing local Keycloak service uses port 18080. Do not set
`DATABASE_URL` or production/deployment variables in the terminal. The
Keycloak image `quay.io/keycloak/keycloak:26.3.5` must be available locally;
if needed, pull it with `docker pull quay.io/keycloak/keycloak:26.3.5`.

From a PowerShell terminal at the repository root:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\start-local-accounting.ps1
```

Choose Business or Bookkeeper when prompted, or pass `-Workspace Business`
or `-Workspace Bookkeeper`. An initial password is requested only when
creating a new local identity, not for an existing identity. The launcher
never resets an existing Keycloak password. Open <http://localhost:5173/LedgerOps/>,
sign in with the existing fictional user `ledgerops.dev` and password, choose **Accounting Workspace**, then select
**Connected PostgreSQL**. The company is the provisioned fictional company,
not the company selected in the Demo Data toolbar. To use the in-memory
preview, select **Fictional Preview** and choose a demo company in the toolbar.

Stop the running launcher before choosing another workspace. The Bookkeeper
workspace uses separate settings, sessions and roles, and reuses the existing
Keycloak identity without changing its credentials. See
[Local client onboarding](./LOCAL_CLIENT_ONBOARDING.md) for client management.

The launcher creates and verifies a dedicated restricted runtime role, applies
the existing migrations, and provisions a fictional owner, company, accounts,
periods and signed context in the workspace database on first setup. It refuses
an unrelated firm or role and never deletes existing databases. Later starts
do not reset ledger records or restore revoked memberships. The seeded open
periods span 12 months before through 24 months after initial setup; dates
outside that range require separate administrative provisioning.

On the next launcher start, an additional **local-only** migration adds account
descriptions, protected seed-account markers and duplicate-name enforcement.
It is not registered in the normal production migration list. An existing
workspace with duplicate account names cannot be upgraded until those
duplicates are resolved; the migration rolls back rather than altering the
records. A separate local-only version 14 adds journal references and safe
draft date changes. Local-only version 15 adds audit pagination indexes and a
separate append-only, company-scoped validation event table; existing audit
records and journal versions remain intact. None of these local migrations
is in the production registry. Use this launcher rather than the standard
migration CLI against the workspace database. If the normal migration
registry later reaches version 13, reconcile the local version sequence
before upgrading; the migration runner rejects conflicts rather than guessing.
The local runtime role receives account-insert permission; the normal runtime
role check still rejects that permission outside local account management.

Local generated development credentials and the Keycloak realm import are
stored outside Git under `%LOCALAPPDATA%\LedgerOps\accounting-dev`. Bookkeeper
settings are stored under `%LOCALAPPDATA%\LedgerOps\accounting-bookkeeper`. The
Keycloak database is in the named Docker volume
`ledgerops-local-keycloak-data`; do not share these files or use them for real
accounts. Protect your Windows profile and do not paste secret values into
logs. Keycloak, PostgreSQL, Vite and the isolated API bind to loopback only.
The development server rejects missing real sessions and does not permit the
demo auth bypass. The normal production server never mounts its ledger routes.
The server build excludes the local server and local migrations. TypeScript
does not clean old output, so previously built local modules can remain in an
existing `dist-server` directory; production builds should use a clean checkout.

Use Ctrl+C to stop the two application processes. The named PostgreSQL and
Keycloak containers remain available for the next start. Stopping either
container does not remove its volume. The connected Journal History includes
soft-deletion reasons when they were recorded.

If Connected PostgreSQL reports that the local accounting service is
unavailable after an account-management upgrade, stop the **old** launcher
that owns ports 3001 and 5173 and start the launcher above again. An older API
rejects the new account-insert grant by design, even after the database
migration succeeds. Do not remove the grant or bypass the role check. A 403
instead means company access was denied; check the user's active membership
and company grant.

The flag is read at Vite startup. It enables the interface only for a Vite
development server in development or E2E mode with `NODE_ENV=development`.
Builds and preview servers cannot enable it, even when the flag is set.
QuickBooks mode never displays the fictional records.

## Real connected browser verification

With ports 3001 and 5173 free, the following prompts for the same fictional
user password and runs the actual Keycloak and PostgreSQL browser workflow,
including an API server restart. It creates and then soft-deletes its uniquely
named test draft and creates and archives its uniquely numbered test account.
The archived account and audit events remain.

```powershell
$secure = Read-Host 'Local fictional user password (at least 12 characters)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $env:LEDGEROPS_LOCAL_USER_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  node --import tsx scripts\verify-local-accounting.ts
} finally {
  Remove-Item Env:LEDGEROPS_LOCAL_USER_PASSWORD -ErrorAction SilentlyContinue
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
```

## API provider testing and integration limits

Run `npm.cmd run test:e2e`; Playwright explicitly enables this flag for its
isolated test server. See [BROWSER_TESTING.md](./BROWSER_TESTING.md) for ports
and browser configuration. The API provider is exercised by an E2E-only fixture
with fictional mocked responses, and by a dedicated test Express app mounting
the existing router against a disposable PostgreSQL schema. The E2E fixture
is not a production route or a real OIDC login. The fixture's provider switch
checks that bypass sessions are rejected and demo
company identifiers are not sent as ledger company identifiers. It does not
provide an interactive database-backed application.

To run the required database integration test, provide a disposable local
PostgreSQL database named with `test` as a separate name component and an
administrator able to create and drop isolated schemas and temporary roles.
Do not use the application database, a hosted database, or real financial
records. The URL must pass the existing loopback-only test database safety
check. The test guard also rejects targets matching `DATABASE_URL`,
`LEDGEROPS_LEDGER_DATABASE_URL`, or `LEDGEROPS_LEDGER_MIGRATION_DATABASE_URL`,
including loopback hostname aliases. Use a separate database whose name does
not include `test` for persistent workspace records. Set
`LEDGEROPS_TEST_DATABASE_URL` through a secure local environment
mechanism, without pasting credentials into shared logs or documentation, then:

```powershell
$env:LEDGEROPS_REQUIRE_POSTGRES = 'true'
npx.cmd vitest run server\companyLedgerService.test.ts --no-file-parallelism
Remove-Item Env:LEDGEROPS_REQUIRE_POSTGRES
```

### Example: disposable PostgreSQL 18 with local Docker Desktop

This example runs **the automated integration test**, not an interactive
connected workspace. Install and start Docker Desktop with a local Docker
daemon; do not use a remote or shared Docker host. In a fresh VS Code
PowerShell terminal, confirm that port 55432 is free and the container name
below is not already in use. Do not configure production credentials or data.
The password is generated solely for this disposable test container.

```powershell
if ($env:DATABASE_URL -or $env:POSTGRES_PASSWORD) {
  throw 'Use a fresh terminal without DATABASE_URL or POSTGRES_PASSWORD.'
}
$env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
docker run -d --name ledgerops-workspace-test-pg `
  -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD `
  -e POSTGRES_USER=postgres -e POSTGRES_DB=ledgerops_test postgres:18-alpine
if ($LASTEXITCODE -ne 0) { throw 'Could not start the disposable PostgreSQL container.' }
docker exec ledgerops-workspace-test-pg pg_isready -U postgres -d ledgerops_test
```

If PostgreSQL is not ready yet, repeat the last command until it succeeds.
Then run:

```powershell
$env:LEDGEROPS_TEST_DATABASE_URL = 'postgresql://postgres:' + $env:POSTGRES_PASSWORD + '@127.0.0.1:55432/ledgerops_test'
$env:LEDGEROPS_REQUIRE_POSTGRES = 'true'
npx.cmd vitest run server\companyLedgerService.test.ts --no-file-parallelism
```

The test creates and removes its own isolated schema and temporary database
roles. Check the test result before stopping the container. When finished,
the following commands remove **only this named disposable container**, its
test data, and the temporary variables from this terminal:

```powershell
docker stop ledgerops-workspace-test-pg
docker rm -v ledgerops-workspace-test-pg
Remove-Item Env:POSTGRES_PASSWORD, Env:LEDGEROPS_TEST_DATABASE_URL, Env:LEDGEROPS_REQUIRE_POSTGRES
```

The test uses a simulated fictional authenticated server session, the restricted runtime
role, RLS, and actual API calls; it verifies persistence across provider
instances, CSRF, audit, version conflicts, company isolation and revocation.
It is required by the PostgreSQL CI no-skip gate. The fixture identity is not
an OIDC authentication ceremony, and a passing test does not verify external
credentials. The PostgreSQL 18 workflow also checks the posting lockout.

The E2E-only mock fixture is separate from the local connected application.
Neither it nor the local development server authorizes a production deployment.
