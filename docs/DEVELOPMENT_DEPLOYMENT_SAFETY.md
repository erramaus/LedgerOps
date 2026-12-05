# Development and deployment safety

## Purpose and scope

This policy lets routine work continue on `verify/migration-diagnostic` without
repeatedly asking for Render screenshots. It separates repository-side checks
from external service configuration and does not authorize production access,
migrations, posting, or deployment.

## Historical external baseline

The project owner previously verified the following Render configuration:

- The LedgerOps Render web service was configured to deploy from `main`.
- Render Auto-Deploy was Off.
- The Render project showed one Node web service and one PostgreSQL database.
- GitHub Pages was configured to deploy only from `main`.

This is a **historical baseline reported by the project owner**, not a current
independent verification. Render settings are external to this repository;
repository files and `npm run safety:check` cannot prove those settings remain
unchanged. No Render credentials or production configuration are stored here.

## Repository review and guardrails

The reviewed repository workflows are:

- `postgres-storage-tests.yml`: pull request and push test workflow with a
  PostgreSQL 18 service, loopback-only `LEDGEROPS_TEST_DATABASE_URL`, and
  required-test reporting. It has read-only repository permissions and no
  deployment step.
- `desktop-encryption-proof.yml`: synthetic-data test workflow scoped to
  `verify/migration-diagnostic`; it uses read-only repository permissions and
  uploads fictional test data only.
- `deploy.yml`: GitHub Pages deployment workflow. It now triggers only on
  pushes to `main`; the manual `workflow_dispatch` trigger was removed so a
  development branch cannot be selected for a Pages deploy.

Repository migration commands remain explicit CLI operations. Production
migrations require the existing production approval flag and command-line
approval; migrations are not run on server startup. Development PostgreSQL
tests use the test-only URL, reject remote/test-host confusion, create a
randomly named `ledgerops_test_*` schema, and clean up only that generated
schema.

At the time this document was prepared, GitHub's branch-protection endpoint
reported no classic protection for `verify/migration-diagnostic` and the
repository ruleset query returned no repository rulesets. Organization-level
rules may still apply. Do not treat GitHub protection as verified unless
queried again.

## Routine local preflight

Before a development commit or push, from the repository root run:

```powershell
npm.cmd run safety:check
```

The command fails unless the current branch is `verify/migration-diagnostic`.
It also checks its upstream and push refspecs, rejects `push.default=matching`,
checks tracked workflows and scripts for deployment paths, confirms Pages is
main-only, confirms the test workflow requires disposable PostgreSQL 18 and
cannot silently accept skipped tests, and checks for sensitive service/database
environment-variable **names** in the current process environment. It never
prints environment values and does not load `.env` files.

Run it from a shell without production/service credentials in its environment.
If it fails because sensitive variable names are present, close that shell and
run the check from a clean development shell; do not paste secret values into
logs or chat.

The preflight is a repository-side guard, not a Git hook and not a server-side
policy. A user can bypass a local check or explicitly name a push ref. Always
review the branch and exact push command; never push to `main`. It does not
perform a commit or push.

## What the preflight cannot establish

The check does not query Render, GitHub Pages project settings, service
environment variables, DNS, production databases, or cloud deployment
configuration. It cannot prove Render's branch or Auto-Deploy setting is still
the historical value. A successful result means only that the checked-in
repository and local Git/process configuration satisfy the tested policy.

Routine development can rely on the recorded external baseline unless there
has been a relevant external configuration change or credible reason to believe
the baseline is stale. Render verification is specifically required before:

- changing Render's connected branch, Auto-Deploy setting, service, database,
  build/start command, environment, or deployment hook;
- changing repository workflows or scripts in a way that could reach a
  production service;
- using an external deployment mechanism or service credential; or
- an incident, provider notice, or other evidence calls the baseline into
  question.

For those cases, use an authorized read-only Render integration if available.
Otherwise request only the specific redacted evidence needed for that change.
Do not request routine screenshots in the absence of such a trigger, and never
claim current external verification without querying Render or receiving
current evidence.

## Production and data boundaries

- Never connect development or CI checks to Render production services.
- Never run Migration 009 against production; do not run production migrations
  without the repository's explicit approval path and a separately approved
  release process.
- Do not add production database credentials to local shells, workflow
  variables, test fixtures, or documentation.
- PostgreSQL CI must use the disposable service and required, non-skipping test
  gate. A local unit-test pass is not PostgreSQL verification.
- This policy changes no accounting behavior, production authentication,
  QuickBooks permissions, or ledger routes.
