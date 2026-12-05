import { describe, expect, it } from 'vitest'
import { DEVELOPMENT_BRANCH, evaluateRepositorySafety } from '../scripts/check-development-deployment-safety.mjs'

const workflows = {
  'deploy.yml': `on:
  push:
    branches: [main]
permissions:
  pages: write
steps:
  - uses: actions/deploy-pages@v4`,
  'postgres-storage-tests.yml': `on:
  push:
    branches: ["**"]
permissions:
  contents: read
services:
  postgres:
    image: postgres:18-alpine
env:
  LEDGEROPS_TEST_DATABASE_URL: postgres://user:pass@127.0.0.1:5432/ledgerops_test
  LEDGEROPS_REQUIRE_POSTGRES: "true"
steps:
  - run: node --import tsx server/postgresRequired.check.ts
  - run: node scripts/assert-postgres-vitest-report.mjs`,
  'desktop-encryption-proof.yml': `on:
  push:
    branches:
      - verify/migration-diagnostic
permissions:
  contents: read`,
}

const packageScripts = {
  test: 'vitest run',
  'safety:check': 'node scripts/check-development-deployment-safety.mjs',
}
const testDatabaseSource = [
  'const LOOPBACK_HOSTS = new Set([\"localhost\", \"127.0.0.1\", \"::1\"] )',
  'const SCHEMA_PATTERN = /^ledgerops_test_/',
  'randomBytes(6)',
  'The test database is the same as the configured application database.',
].join('\n')

function check(overrides = {}) {
  return evaluateRepositorySafety({
    branch: DEVELOPMENT_BRANCH,
    upstream: `origin/${DEVELOPMENT_BRANCH}`,
    pushDefault: 'simple',
    pushRemote: '',
    remotePushDefault: '',
    workflows,
    packageScripts,
    testDatabaseSource,
    environmentNames: [],
    ...overrides,
  })
}

describe('development/deployment safety preflight', () => {
  it('accepts the reviewed development branch and isolated PostgreSQL workflows', () => {
    expect(check()).toEqual([])
  })

  it.each(['main', 'feature/other'])('rejects a checkout on %s', (branch) => {
    expect(check({ branch })).toContain(
      `Current branch must be ${DEVELOPMENT_BRANCH}; refusing safety preflight on another branch.`,
    )
  })

  it('rejects an upstream or explicit push refspec targeting main', () => {
    expect(check({ upstream: 'origin/main' })).toContain(`Configured upstream must be origin/${DEVELOPMENT_BRANCH}.`)
    expect(check({ pushRefspecs: ['HEAD:refs/heads/main'] })).toContain('A configured push refspec targets main.')
    expect(check({ pushRefspecs: ['refs/heads/*:refs/heads/*'] })).toContain('A configured push refspec targets main.')
    expect(check({ pushDefault: 'matching' })).toContain('push.default=matching may push main; configure a branch-scoped push mode.')
    expect(check({ pushRemote: 'production' })).toContain('The branch push remote must be origin.')
  })

  it('rejects manual Pages deployment and deployment commands in development workflows', () => {
    expect(check({
      workflows: {
        ...workflows,
        'deploy.yml': `${workflows['deploy.yml']}\n  workflow_dispatch:`,
      },
    })).toContain('GitHub Pages deployment must not have manual or non-main workflow triggers.')

    expect(check({
      workflows: {
        ...workflows,
        'desktop-encryption-proof.yml': `${workflows['desktop-encryption-proof.yml']}\nrun: render deploy`,
      },
    })).toContain('desktop-encryption-proof.yml contains a deployment, Pages, Render, or migration command.')
  })

  it('rejects production database references and service credentials by name without exposing values', () => {
    expect(check({
      workflows: {
        ...workflows,
        'unsafe.yml': 'env:\n  LEDGEROPS_TEST_DATABASE_URL: ${{ secrets.PRODUCTION_DATABASE_URL }}',
      },
    })).toContain('unsafe.yml accesses a configured secret; development workflows must use synthetic or disposable resources only.')
    expect(check({ environmentNames: ['PRODUCTION_DATABASE_URL'] })).toContain(
      'Sensitive production/service environment variables are present; unset them before running the preflight.',
    )
  })

  it('rejects PostgreSQL workflows without required disposable database guards', () => {
    expect(check({
      workflows: {
        ...workflows,
        'postgres-storage-tests.yml': workflows['postgres-storage-tests.yml'].replace('postgres:18-alpine', 'postgres:latest'),
      },
    })).toContain('PostgreSQL CI must require a disposable PostgreSQL 18 test database.')
  })
})
