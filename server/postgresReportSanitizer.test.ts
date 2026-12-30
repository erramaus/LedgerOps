import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const script = resolve('scripts', 'sanitize-postgres-vitest-report.mjs')

describe('PostgreSQL CI report sanitizer', () => {
  it('exports only allowlisted metadata without credentials or failure messages', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ledgerops-report-test-'))
    try {
      const input = join(directory, 'input.json')
      const output = join(directory, 'output.json')
      const secret = 'private-password-and-connection-url'
      writeFileSync(input, JSON.stringify({
        numPassedTests: 1,
        numFailedTests: 1,
        numPendingTests: 0,
        secret,
        testResults: [{
          name: `/private/${secret}/migrations.test.ts`,
          status: 'failed',
          message: secret,
          assertionResults: [
            { status: 'passed', title: secret },
            { status: 'failed', failureMessages: [secret] },
          ],
        }],
      }))
      execFileSync(process.execPath, [script, input, output])
      const sanitized = readFileSync(output, 'utf8')
      expect(sanitized).not.toContain(secret)
      expect(JSON.parse(sanitized)).toEqual({
        passed: 1,
        failed: 1,
        pending: 0,
        suites: [{
          file: 'migrations.test.ts',
          status: 'failed',
          tests: [{ index: 1, status: 'passed' }, { index: 2, status: 'failed' }],
        }],
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('fails closed without producing an artifact when the input is invalid', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ledgerops-report-test-'))
    try {
      const input = join(directory, 'input.json')
      const output = join(directory, 'output.json')
      writeFileSync(input, '{"numFailedTests":"secret"}')
      const result = spawnSync(process.execPath, [script, input, output], { encoding: 'utf8' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('no report will be uploaded')
      expect(result.stderr).not.toContain('secret')
      expect(() => readFileSync(output)).toThrow()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('PostgreSQL onboarding coverage gate', () => {
  it('rejects a missing or skipped onboarding suite and accepts a passing onboarding assertion', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ledgerops-coverage-test-'))
    try {
      const report = join(directory, 'report.json')
      const run = (testResults: unknown[]) => {
        writeFileSync(report, JSON.stringify({ numFailedTests: 0, numPassedTests: 1, numPendingTests: 0, testResults }))
        return spawnSync(process.execPath, [resolve('scripts', 'assert-postgres-vitest-report.mjs'), report], { encoding: 'utf8' })
      }
      const suite = (status: string) => [{
        name: 'server/localClientManagement.postgres.test.ts',
        assertionResults: [{ title: 'persists two isolated client profiles and archives without deleting them', status }],
      }]
      expect(run([]).stderr).toContain('local client onboarding coverage did not pass')
      expect(run(suite('pending')).stderr).toContain('local client onboarding coverage did not pass')
      expect(run(suite('passed')).stderr).toContain('local Sandbox isolation coverage did not pass')
      const sandbox = (status: string) => [{
        name: 'server/localQuickBooks.postgres.test.ts',
        assertionResults: [{ title: 'isolates two Sandbox connections across restart, refresh, authorization changes, and revocation', status }],
      }]
      expect(run([...suite('passed'), ...sandbox('pending')]).stderr).toContain('local Sandbox isolation coverage did not pass')
      expect(run([...suite('passed'), ...sandbox('passed')]).stderr).toContain('authorized-review suite was not executed')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
