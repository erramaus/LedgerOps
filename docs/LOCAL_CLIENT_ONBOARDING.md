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

QuickBooks Online is recorded as a client preference during onboarding.
An explicitly enabled local-only Sandbox integration can be connected after
the client is saved. The separate existing shared OAuth implementation is
not used for local client connections. Xero is a future integration.

Plaid Link is not configured in this workspace. CSV statement import is not
implemented as a company-scoped review-only workflow. Both are explicitly
unavailable in the wizard; no banking passwords are requested or stored.
Newly onboarded books start with an empty chart of accounts and do not post
journal entries.

If client creation succeeds but book setup fails, the client remains saved.
Use **Retry setup** rather than creating it again. If loading clients fails,
use **Retry loading clients** after the local service is available.

## Local QuickBooks Sandbox

This feature is Windows-only and disabled by default. It requires a local
workspace with client onboarding, an Intuit **development** client ID and
secret, and an Intuit Sandbox company. Use it only on a trusted local machine;
it is not a multi-user server and uses HTTP on localhost. Register exactly
`http://localhost:5173/api/local-quickbooks/callback` as the development
redirect URI. Never use production credentials or a production company.

To explicitly upgrade and enable the local workspace, set the following in a
private PowerShell session, then start the launcher. The secret is prompted
without echoing it; do not paste it into a command or save it in the repository.

```powershell
$env:LEDGEROPS_LOCAL_QUICKBOOKS = 'true'
$env:QUICKBOOKS_ENVIRONMENT = 'sandbox'
$env:QUICKBOOKS_REDIRECT_URI = 'http://localhost:5173/api/local-quickbooks/callback'
$env:QUICKBOOKS_CLIENT_ID = Read-Host 'Intuit development client ID'
$secret = Read-Host 'Intuit development client secret' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
  $env:QUICKBOOKS_CLIENT_SECRET = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\start-local-accounting.ps1 -Workspace Bookkeeper
} finally {
  Remove-Item Env:LEDGEROPS_LOCAL_QUICKBOOKS,Env:QUICKBOOKS_ENVIRONMENT,Env:QUICKBOOKS_REDIRECT_URI,Env:QUICKBOOKS_CLIENT_ID,Env:QUICKBOOKS_CLIENT_SECRET -ErrorAction SilentlyContinue
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
```

The explicit opt-in adds local-only migrations 17–19 and restricted grants.
It never changes the production migration registry. Subsequent starts must
set the opt-in and credentials again to expose the integration; without them,
the connection table remains installed but the integration is disabled.
When enabled, the local server reserves the IPv6 localhost callback path
alongside the IPv4 frontend; it refuses to start if IPv6 cannot be reserved.

On **Clients**, connect each active client separately and select its Sandbox
company. After the Intuit callback, return to **Clients** to see the result.
The same Sandbox company cannot be connected to two clients in one workspace.
Company verification requires an Intuit-signed OpenID realm claim matching the
OAuth callback. The returned `CompanyInfo.Id` is an entity ID, not the realm
ID, and the Sandbox endpoint alone does not verify the realm in the URL.
Live OpenID realm verification remains a release blocker; do not treat the mocked
authorization tests as confirmation that Intuit issues the required claim.
Pause further live authorization tests until that verification is resumed.
Connections created before this verification remain stored but cannot load
records until explicitly disconnected and reauthorized.
Each client offers paginated, read-only chart-of-accounts and selected
transaction-type queries. No accounting records are imported, modified, or
posted to either system. Intuit's accounting OAuth scope itself permits more
than read access; this integration implements only read operations.

After opening a local client, the main navigation uses that client for
Sandbox records and reports. The local client selector switches scope; use
**Exit local client** to return to the existing preview. The records shown
use paginated reads. QuickBooks report figures are requested
for the selected client and dates; unavailable data is reported as an error,
not replaced with demo data.

The local Sandbox pages provide read-only balances, searchable transaction and
document lists, supported expense-line categories, limited review indicators,
and formatted reports. Document settlement is derived from the remaining
balance, not asserted to be a payment. Totals are unavailable when records
have unknown balances or currencies, currencies differ, or credits make the
result ambiguous. Up to 50,000 records per type are read in ID order.
The integration checks the count before and after paging, rejects duplicate
IDs and count mismatches, and fails explicitly above the limit. These checks
cannot detect every concurrent change: QuickBooks can change during the read,
so this is not an atomic snapshot.

Reconcile stores separate review drafts for each client, Sandbox company,
account and statement period. Each save appends a version with the authenticated
reviewer and timestamp; stale saves are rejected. Period history remains in
the local database on disconnect and is accessible again only when the same
Sandbox company is reconnected to that client. The earlier account-only draft
is still accessible under **Legacy account draft** and is removed on disconnect.
Save before switching clients or pages. Checkmarks and entered statement
balances do not reconcile or clear transactions; historical balances and
complete account registers are unavailable. Review indicators include
purchase expense lines, unusual amounts, potential duplicates and unavailable
fields, plus overdue invoices and bills; decisions are not saved.

Under **Reconcile → Import statements**, select a client's bank or credit card
account, statement period and currency, then upload a CSV (maximum 64,000
bytes and 5,000 transactions). Confirm the column mapping, date format and
balance direction. Comma, semicolon and tab delimiters are supported, along
with ISO dates or explicitly chosen month/day/year and day/month/year dates.
Amounts use decimal cents; unsupported bank formats must be converted before
import. Ambiguous dates, out-of-period rows, skipped zero amounts,
invalid rows and inconsistent provided opening/closing balances block import.
If either balance is omitted, the balance equation is explicitly unverified.
QuickBooks verifies the selected account and, when available, its currency;
otherwise currency requires manual confirmation. Exact and normalized
duplicates for the same client, Sandbox company and account are blocked.
Overlapping periods require explicit confirmation; overlapping import IDs,
the authenticated reviewer and timestamp are retained.

Imports are append-only and scoped to the client, Sandbox company and account.
The local database retains the file name, content identifier, mapping,
normalized statement lines, balances and overlap confirmations, not the
original CSV file. The account-scoped history limit is 1,000 imports and
10,000 match events; further saves are blocked rather than hiding older history.
Statement lines are sensitive financial information stored
in the local database; token encryption does not encrypt these lines.
Period review displays overlapping imported evidence. Candidate matching reads
supported QuickBooks types without changing them and compares exact date,
absolute amount, account reference and currency. Candidates are suggestions,
not confirmed matches: direction, unsupported types and unavailable fields
require manual review. A failed or incomplete QuickBooks read prevents matching.
After reviewing direction, an owner can confirm a candidate; the server
rechecks its account, date, currency and amount against QuickBooks. Removing a
match requires a reason. Both actions are append-only and retain reviewer and
timestamp. A previously confirmed match is not automatically reverified when
QuickBooks changes and must not be interpreted as a current reconciliation.
Importing or viewing a statement never posts, clears or reconciles anything.

Month End permits an individual financial statement review sign-off, not a
month close. It records the authenticated reviewer, date, report checks,
figures and source counts; reopening requires a reason and preserves history.
The server checks report dates, USD currency, accrual basis and report
arithmetic, and requires versioned records for the supported account,
transaction, invoice, bill and credit entities. It reads those records and
both statements twice, checks page counts and uniqueness, and refuses to sign
when evidence is unavailable, inconsistent or exceeds 10,000 source records.
Sign-off rechecks the evidence server-side. Later verification marks the
review stale when supported source data changes; until verification succeeds,
its currentness is unknown. The reads are not atomic and do not cover every
possible QuickBooks entity, so they cannot prove that all books are complete
or detect every concurrent change.

Receipts, historical reconciliation completion, client requests and other
checklist inputs remain unavailable; overall closing stays blocked rather than
treating unknown evidence as complete. The separate local accounting workspace
continues to use its own PostgreSQL ledger rather than importing QuickBooks.

The database stores each client's token pair encrypted using Windows DPAPI for
the current Windows user, bound to its firm and client. Database row security
and active owner and client-membership checks enforce client isolation. Tokens
are not sent to the browser. Windows DPAPI does not protect against other
processes running as the same Windows user. Backing up the database alone
does not preserve the ability to decrypt tokens under a different Windows
profile; revoke access in Intuit and reconnect if the profile is lost.
The workspace signing key also binds Sandbox company identifiers: disconnect
all clients before rotating that key. The integration refuses a mismatched key.

Disconnect first revokes the token with Intuit and removes the local record
only after confirmed revocation. Archived clients can still be disconnected.
If revocation or key recovery fails, manually revoke the app in Intuit, then
use **Remove local connection after manual revocation**. This removes the
local record only and cannot verify Intuit's revocation. A crash or database
failure during a token rotation can also require manual revocation and
reconnection.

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
