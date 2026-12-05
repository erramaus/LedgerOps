import { defineConfig } from '@playwright/test'
import { join } from 'node:path'

const portText = process.env.LEDGEROPS_E2E_PORT ?? '5199'
const port = Number(portText)
if (!/^[0-9]+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('LEDGEROPS_E2E_PORT must be a TCP port from 1 to 65535')
}
const origin = `http://127.0.0.1:${port}`

// Uses the Edge/Chrome already on the machine; set PW_CHANNEL=chrome to switch.
export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  fullyParallel: true,
  workers: 4,
  outputDir: join('test-results', `run-${process.pid}`),
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: `${origin}/LedgerOps/`,
    channel: process.env.PW_CHANNEL || 'msedge',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `npx vite --mode e2e --host 127.0.0.1 --port ${port} --strictPort`,
    env: { LEDGEROPS_DEV_ACCOUNTING_WORKSPACE: 'true' },
    url: `${origin}/LedgerOps/`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
