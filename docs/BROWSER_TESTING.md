# Browser testing

Run the complete browser suite from the repository root in VS Code's
PowerShell terminal:

```powershell
npm.cmd run test:e2e
```

The default is four parallel workers with no automatic retries. Playwright
starts and stops its own Vite server on `127.0.0.1:5199`; it refuses to reuse
an existing server or silently choose another port. If that port is in use,
stop the conflicting server only if it is yours, or choose another port for
this terminal:

```powershell
$env:LEDGEROPS_E2E_PORT = '5200'
npm.cmd run test:e2e
Remove-Item Env:LEDGEROPS_E2E_PORT
```

Use a different port for each simultaneous Playwright invocation. The suite
uses Microsoft Edge by default; set `PW_CHANNEL=chrome` in the terminal to
use an installed Chrome instead. Each invocation also uses its own
`test-results` subdirectory, so one run does not erase another run's traces.

The E2E Vite mode disables Fast Refresh and the normal development API proxy.
Browser API calls are intercepted by per-test in-memory fakes; unhandled API
calls are rejected instead of reaching a backend. Each test's real Express
routers share one loopback server and a bounded keep-alive connection pool;
the server closes with its page. Fakes, browser contexts, and their data are
isolated per test. This avoids starting an ephemeral server for every fake API
request, which previously created heavy Windows TCP `TIME_WAIT` pressure.

The browser suite uses fictional data and does not verify PostgreSQL or
authorize production accounting access. Run the required disposable
PostgreSQL workflow separately for database guarantees.
