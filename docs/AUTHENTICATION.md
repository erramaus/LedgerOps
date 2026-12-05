# LedgerOps authentication setup

LedgerOps signs users in with OpenID Connect (authorization code + PKCE) and keeps the session server-side in Postgres. The browser only holds an opaque `HttpOnly; SameSite=Lax; Secure` session cookie (`__Host-ledgerops.sid` in production).

## What you must set up

1. **An OIDC identity provider** (for example an Auth0 application of type *Regular Web Application*).
   - Allowed Callback URL: `https://ledgerops.onrender.com/api/auth/callback`
   - Disable public sign-ups so only people you invite can create accounts.
   - Note the issuer URL, client ID and client secret.
2. **A Render Postgres database** in the same region as the web service. Copy its **Internal Database URL**.
3. **Environment variables on the Render web service** (see `.env.example`):

| Variable | Value |
| --- | --- |
| `FRONTEND_URL` | `https://ledgerops.onrender.com` |
| `SESSION_SECRET` | random string, 32+ characters |
| `OIDC_ISSUER_URL` | issuer URL from your provider |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | from your provider |
| `AUTH_ALLOWED_EMAILS` | comma-separated emails permitted to sign in |
| `DATABASE_URL` | Render Internal Database URL |
| `QUICKBOOKS_*` | unchanged; `QUICKBOOKS_ENVIRONMENT` must stay `sandbox` |

The Intuit redirect URI stays `https://ledgerops.onrender.com/api/quickbooks/callback`.

The session table (`user_sessions`) is created automatically on first start.

## Behaviour

- Fail closed: if any required variable is missing, the server logs which one and returns `401` for every QuickBooks route.
- Only emails in `AUTH_ALLOWED_EMAILS` with a verified email at the provider can sign in.
- A separately provisioned active owner membership for the exact validated OIDC issuer and subject is also required. Exactly one active firm membership is allowed for this initial owner-only login; unknown, revoked, non-owner or ambiguous memberships are denied.
- Membership is rechecked on each protected request. Existing sessions without a firm binding require a new sign-in. Starting a new login ends the previous session, including if the new login fails.
- A revoked membership blocks requests while revoked; reactivation may allow a previously issued, unexpired session again unless it was destroyed. Membership checks are not yet transactional with bookkeeping operations, so an already in-flight operation may finish after revocation.
- Sessions expire after 8 hours idle and 12 hours absolute.
- State-changing requests need the `X-CSRF-Token` header from `GET /api/auth/session` and a same-origin `Origin`.
- QuickBooks OAuth state is stored in the signed-in session, expires after 10 minutes and works once.
- `POST /api/quickbooks/connect` replaced the old `GET /api/quickbooks/connect`.

## Local development

For the isolated fictional PostgreSQL accounting workspace with a real local
Keycloak login, use [the accounting development guide](./ACCOUNTING_WORKSPACE_DEVELOPMENT.md).
That server does not allow the demo bypass or connect to QuickBooks.

Create a provider application with callback `http://localhost:5173/api/auth/callback`, set the variables above in `.env` with `FRONTEND_URL=http://localhost:5173`, provision the owner as described below, and run `npm run dev:all`. Without `DATABASE_URL`, development uses in-memory session and firm stores; no owner is provisioned there, so real OIDC sign-in is unavailable after restart. The local demo bypass below remains available.

## Explicit owner provisioning

**Release blocker:** deploying the owner-membership requirement before the exact owner has been provisioned and verified will lock out existing sign-ins. Existing sessions also require a new sign-in. Do not deploy until the firm, issuer, subject, active owner membership and verified allowlisted email have been checked through an approved production rollout and recovery plan. The application cannot independently guarantee that this preparation has occurred.

This is an administrative database operation, not a web endpoint or an automatic first-login grant. First, an authorized administrator must create a firm in the migrated database and obtain its UUID through a trusted administrative process. Obtain the exact OIDC subject from the identity provider's administrative console, independently verify the person's identity and verified email, and put that email in `AUTH_ALLOWED_EMAILS`. Use the exact issuer string in the provider's validated ID tokens for `OIDC_ISSUER_URL`; issuer and subject comparisons are exact. Do not use an email address as a substitute for the subject.

On a trusted administrator machine, with the intended `DATABASE_URL` and `OIDC_ISSUER_URL` already configured, build the server and run in a VS Code PowerShell terminal:

```powershell
npm run build:server
$env:LEDGEROPS_OWNER_FIRM_ID = '<existing-firm-uuid>'
$env:LEDGEROPS_OWNER_SUBJECT = '<exact-oidc-subject>'
npm run owner:provision -- --approve-owner-provision
Remove-Item Env:LEDGEROPS_OWNER_FIRM_ID, Env:LEDGEROPS_OWNER_SUBJECT
```

Confirm the database target and authorization before running: this command **writes** to the configured database. It checks migration readiness but does not apply migrations. It creates the OIDC user if absent and inserts an active owner membership in one transaction. Duplicate or revoked existing memberships are not reactivated or modified; review them through a separately authorized administrative process. Do not place identifiers or database credentials in source control or expose them in shared terminals. This foundation has no user-facing firm administration or automatic firm creation.

Owner membership is not client authorization: existing accounting routes and records are not yet firm/client scoped. Do not use real client financial data until those controls, per-client QuickBooks connections, and production operational safeguards are implemented and verified.

## Known limits (later phases)

- The QuickBooks connection is still one shared, in-memory connection for the whole server, not per user or client.
- The GitHub Pages build cannot hold a session; its Sign in button redirects to the Render site.

## Local development auth bypass (temporary, demo data only)

Lets you open LedgerOps on your own machine without signing in. The OIDC login, sessions and Postgres code are unchanged.

### Enable it in VS Code
1. Open the repo and a terminal (`Ctrl+``). In the project root create `.env` (it is gitignored; copy `.env.example` if you like) containing:
   ```
   NODE_ENV=development
   LEDGEROPS_DEV_BYPASS_AUTH=true
   FRONTEND_URL=http://localhost:5173
   ```
2. Run `npm run dev:all`, then open <http://localhost:5173>. You land on the Dashboard with all five demo companies.
3. The API terminal prints `LOCAL DEVELOPMENT AUTH BYPASS IS ACTIVE`. If it prints `LEDGEROPS_DEV_BYPASS_AUTH was REFUSED`, the reason follows; sign-in stays required.
4. To turn it off, delete the two lines (or set the flag to anything but `true`) and restart `npm run dev:all`.

### What it does and does not do
- The **server** decides. The browser only displays what `GET /api/auth/session` reports; a frontend variable can never authorize anything.
- It is refused unless the flag is exactly `true`, `NODE_ENV` is exactly `development`, `FRONTEND_URL` is `http://localhost` or `http://127.0.0.1`, and none of `RENDER*`, `GITHUB_ACTIONS`, `GITHUB_PAGES`, `CI` is set. Anything else fails closed.
- While active the API listens on `127.0.0.1` only, and every request must come from loopback, be addressed to localhost and carry no `X-Forwarded-For`.
- Demo routes (`/api/demo-*`, reconciliations, month-end) work. CSRF is still enforced: the token comes from `GET /api/auth/session`.
- `/api/quickbooks/*` still needs a real OIDC sign-in and returns `401` in bypass mode. Reconciliation and month-end routes get a QuickBooks gateway that refuses every call in bypass mode. QuickBooks Sandbox restrictions are untouched.
- GitHub Pages and Render builds ignore the flag (the Render build also requires `NODE_ENV=production`/https, which forces production mode).

## Durable storage for reconciliations and other records

Reconciliations (and other saved work) are kept in server memory unless `DATABASE_URL` points at a Postgres database.
In memory they are labelled "Temporary local development records" in the app and are lost when the server restarts.
To keep them, set `DATABASE_URL` in `.env` (locally) or in the Render environment, then restart the server.

Settings > Demo Data > Development storage shows the live status reported by the backend (Database-backed, Temporary or Unknown). The app never displays the connection string; set it only in .env or the Render environment, for example DATABASE_URL=postgres://user:password@host:5432/ledgerops.
