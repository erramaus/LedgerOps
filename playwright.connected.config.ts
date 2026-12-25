import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  testMatch: 'connectedAccounting.local.spec.ts',
  workers: 1,
  retries: 0,
  reporter: 'list',
  timeout: 60_000,
  use: {
    baseURL: 'http://localhost:5173/LedgerOps/',
    channel: process.env.PW_CHANNEL || 'msedge',
    headless: process.env.LEDGEROPS_CONNECTED_E2E_MANUAL_LOGIN !== 'true',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
})
