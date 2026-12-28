# Local client onboarding

Client onboarding is available only in the isolated local accounting workspace.
It is not enabled by the Render production build or the production migration
registry.

## Workspace requirements

Start the separate Bookkeeper workspace from the repository root:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\start-local-accounting.ps1 -Workspace Bookkeeper
```

Open <http://localhost:5173/LedgerOps/> and sign in with the existing local
Keycloak user and password. On **Clients**, select **Add Client**, complete the
four steps, and choose **Save Client & Open Books**. Use **Connected client**
in the accounting workspace to switch between active clients.

To switch workspaces, stop the running launcher with Ctrl+C, then use the same
command with `-Workspace Business` or `-Workspace Bookkeeper`. Omitting the
parameter displays a choice. Only one workspace can use the local app ports
at a time; each has its own database, sessions, firm and restricted roles.
Signing in again may be necessary when switching. Startup does not change an
existing Keycloak password.

Fresh Bookkeeper workspaces are provisioned as Bookkeeper firms so they can own
more than one active company. Each new client is a `firm_clients` company with an
active owner membership, its own company-scoped ledger settings and accounting
periods, and an independent chart, journal, and audit scope. Client profile
fields are saved in PostgreSQL. Archiving changes company status and retains
its history; it does not delete accounting data.

The Bookkeeper database is `ledgerops_bookkeeper_dev`; the Business database is
`ledgerops_workspace_dev`. The launcher refuses an existing Bookkeeper database
without its matching local ownership marker and refuses to recreate a missing
database associated with existing Bookkeeper settings. The existing Business
database is not used to provision Bookkeeper.

The onboarding migration is local-only version 16. The launcher applies it only
to a fresh workspace or when it is already present. Existing local databases
are not converted from Business to Bookkeeper and are not given this migration
as a workaround: migration 007 keeps account type immutable and limits Business
firms to one active company. The UI explains when a legacy database needs a
fresh local Bookkeeper workspace.

The client manager uses a dedicated restricted local database role, separate
from the ledger runtime role. The runtime role's posting lockout, company
authorization, and row-level security checks are unchanged.

## Connection status

QuickBooks Online is recorded as a client preference only. The existing OAuth
implementation has shared connection state and is not safe to associate with
multiple clients, so the onboarding wizard does not start it or claim a
connection succeeded. Xero is a future integration.

Plaid Link is not configured in this workspace. CSV statement import is not
implemented as a company-scoped review-only workflow. Both are explicitly
unavailable in the wizard; no banking passwords are requested or stored.
Newly onboarded books start with an empty chart of accounts and do not post
journal entries.

If client creation succeeds but book setup fails, the client remains saved.
Use **Retry setup** rather than creating it again. If loading clients fails,
use **Retry loading clients** after the local service is available.

## Browser verification

The standard browser suite skips the three connected-service tests, including
real OIDC sign-in and local client onboarding. Its passing mocked tests do not
verify live authentication or PostgreSQL persistence. Run the opt-in tests
separately when an isolated local workspace is available; they were not run
in the latest standard browser verification.

The two-client local browser scenario is opt-in with
`LEDGEROPS_CONNECTED_E2E=true` and
`LEDGEROPS_CONNECTED_E2E_CLIENTS=true`. It requires a fresh local Bookkeeper
workspace and uses generated fictional names and account details. With the
Bookkeeper launcher running, a real user can sign in to a visible test browser
without providing a password to the test process:

```powershell
$env:LEDGEROPS_CONNECTED_E2E = 'true'
$env:LEDGEROPS_CONNECTED_E2E_CLIENTS = 'true'
$env:LEDGEROPS_CONNECTED_E2E_MANUAL_LOGIN = 'true'
try {
  npx.cmd playwright test --config playwright.connected.config.ts --grep 'local client onboarding'
} finally {
  Remove-Item Env:LEDGEROPS_CONNECTED_E2E,Env:LEDGEROPS_CONNECTED_E2E_CLIENTS,Env:LEDGEROPS_CONNECTED_E2E_MANUAL_LOGIN -ErrorAction SilentlyContinue
}
```

The test retains its fictional clients and accounting history; one client is
archived. It does not delete records or post journals.

For restart verification in a disposable local workspace, set
`LEDGEROPS_CONNECTED_E2E_CLIENT_SUFFIX` to a fixed alphanumeric value and
run the same test with `LEDGEROPS_CONNECTED_E2E_PHASE=before`. Restart the
workspace, then run it with `LEDGEROPS_CONNECTED_E2E_PHASE=after` and the
same suffix. These phases leave both fictional clients active and check their
separate account records before and after the restart.
