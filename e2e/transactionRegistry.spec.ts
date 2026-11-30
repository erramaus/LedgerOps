import { expect, test } from '@playwright/test'
import request from 'supertest'
import { getAdditionalDemoCompany } from '../shared/demoCompanyBooks'
import { createApp, type QuickBooksGateway } from '../server/app'
import type { AppConfig } from '../server/config'
import { mockApp } from './support'

test('reads the scoped registry without enabling receipt matching', async ({ page }) => {
  const config: AppConfig = {
    production: false, appOrigin: 'http://localhost:5173', corsOrigins: new Set(['http://localhost:5173']),
    allowedEmails: new Set(), webRoot: '/nonexistent', devBypassAuth: true,
  }
  const app = createApp({ config, quickbooks: {} as QuickBooksGateway })
  await mockApp(page)
  await page.route('**/api/transaction-registry/**', async (route) => {
    const url = new URL(route.request().url())
    const response = await request(app).get(`${url.pathname}${url.search}`)
    await route.fulfill({ status: response.status, json: response.body })
  })
  await page.goto('./')
  const fixture = getAdditionalDemoCompany('green-leaf-landscaping')!.transactions[0]
  const result = await page.evaluate(async (id) => {
    const own = await fetch(`/api/transaction-registry/demo/green-leaf-landscaping/${encodeURIComponent(id)}`)
    const other = await fetch(`/api/transaction-registry/demo/abc-plumbing/${encodeURIComponent(id)}`)
    const quickbooks = await fetch('/api/transaction-registry/quickbooks/quickbooks-sandbox')
    return { own: await own.json(), other: other.status, quickbooks: quickbooks.status }
  }, fixture.id)
  expect(result.own.transaction).toMatchObject({ id: fixture.id, clientId: 'green-leaf-landscaping', amountCents: fixture.amountCents, verificationStatus: 'verified-server-snapshot' })
  expect(result.other).toBe(404)
  expect(result.quickbooks).toBe(401)
  await page.locator('nav.main-nav').getByRole('button', { name: 'Client Requests' }).click()
  await expect(page.getByText(/Receipt matching remains unavailable/)).toBeVisible()
})
