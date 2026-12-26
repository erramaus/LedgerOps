import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { loadConfig } from './config.js'
import { createDemoResetRouter } from './demoReset.js'
import { shouldSeedDemoRecords } from './demoSeed.js'

describe('production demo data approval', () => {
  it('requires exact explicit approval before production seed data is inserted', () => {
    expect(shouldSeedDemoRecords(false, false)).toBe(true)
    expect(shouldSeedDemoRecords(true, false)).toBe(false)
    expect(shouldSeedDemoRecords(true, true)).toBe(true)

    const config = loadConfig({
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://ledgerops.example.invalid',
      SESSION_SECRET: 'x'.repeat(48),
      OIDC_ISSUER_URL: 'https://idp.example.invalid',
      OIDC_CLIENT_ID: 'test-client',
      OIDC_CLIENT_SECRET: 'test-secret',
      AUTH_ALLOWED_EMAILS: 'operator@example.invalid',
      DATABASE_URL: 'postgresql://test.invalid/ledgerops',
      LEDGEROPS_PRODUCTION_DEMO_DATA_APPROVED: 'TRUE',
    })
    expect(config.app.productionDemoDataApproved).toBe(false)

    const renderConfig = loadConfig({
      NODE_ENV: 'development',
      FRONTEND_URL: 'http://localhost:5173',
      SESSION_SECRET: 'x'.repeat(48),
      OIDC_ISSUER_URL: 'https://idp.example.invalid',
      OIDC_CLIENT_ID: 'test-client',
      OIDC_CLIENT_SECRET: 'test-secret',
      AUTH_ALLOWED_EMAILS: 'operator@example.invalid',
      DATABASE_URL: 'postgresql://test.invalid/ledgerops',
      RENDER_SERVICE_ID: 'srv-ledgerops-test',
    })
    expect(renderConfig.app.production).toBe(true)
    expect(shouldSeedDemoRecords(renderConfig.app.production, renderConfig.app.productionDemoDataApproved === true)).toBe(false)
  })

  it('blocks production demo resets unless the data operation is approved', async () => {
    const repository = { reset: vi.fn(async () => undefined) }
    const app = express().use(express.json(), createDemoResetRouter(repository, false))
    const response = await request(app)
      .post('/')
      .send({ clientIds: ['abc-plumbing'] })

    expect(response.status).toBe(403)
    expect(repository.reset).not.toHaveBeenCalled()
  })
})
