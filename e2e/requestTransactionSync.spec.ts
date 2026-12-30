import { expect, test, type Page } from '@playwright/test'
import { FakeClientRequests, FakeMonthEnd, FakeReconciliations, mockApp } from './support'

const nav = (page: Page, name: string) => page.locator('nav.main-nav').getByRole('button', { name: new RegExp(name) })
const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }

test('links the correct server request to a transaction and Month End across response, completion and refresh', async ({ page }) => {
  const fake = new FakeClientRequests()
  const created = await fake.store.create(scope, {
    requestType: 'Transaction Question', question: 'Explain the Adobe expense', priority: 'High',
    relatedTransactionId: 'txn-004', relatedTransaction: 'Adobe', relatedAmount: '$59.99',
  }, 'Waiting for Client', {})
  await fake.store.create({ source: 'demo', clientId: 'smith-construction' }, {
    requestType: 'Custom Question', question: 'Other client question', priority: 'Medium',
    relatedTransactionId: 'txn-004', relatedTransaction: 'Adobe', relatedAmount: '$59.99',
  }, 'Waiting for Client', {})
  const reconciliations = new FakeReconciliations()
  const monthEnd = new FakeMonthEnd(reconciliations)
  reconciliations.seedDemo()
  await monthEnd.seedDemo()
  await mockApp(page, { clientRequests: fake, reconciliations, monthEnd })
  await page.goto('./')
  await page.locator('label.client-switcher select').selectOption({ label: 'ABC Plumbing' })
  await nav(page, 'Transactions').click()
  await page.locator('.transaction-row').filter({ hasText: 'Adobe' }).click()
  const links = page.getByRole('region', { name: 'Linked client requests' })
  await expect(links).toContainText('Explain the Adobe expense')
  await expect(links).toContainText('Waiting for Client')
  await expect(links).not.toContainText('Other client question')
  await expect(links.getByRole('button', { name: 'Open Request' })).toHaveCount(1)
  await links.getByRole('button', { name: 'Open Request' }).click()
  await expect(page.getByRole('region', { name: 'Server request actions' })).toBeVisible()
  await page.getByRole('button', { name: 'All requests' }).click()
  await page.getByRole('button', { name: /Simulated Client View/ }).click()
  await page.getByTestId('request-card').filter({ hasText: 'Explain the Adobe expense' }).getByRole('button', { name: 'View Request' }).click()
  await page.getByRole('region', { name: 'Server request actions' }).getByLabel('Simulated response').fill('The subscription is for design software.')
  await page.getByRole('region', { name: 'Server request actions' }).getByRole('button', { name: 'Send simulated response' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Message saved' })).toBeVisible()
  await nav(page, 'Month End').click()
  await expect(page.getByTestId('step-missing-info')).toContainText('1 client question is still open')
  await nav(page, 'Transactions').click()
  await page.locator('.transaction-row').filter({ hasText: 'Adobe' }).click()
  await links.getByRole('button', { name: 'Open Request' }).click()
  await page.getByRole('region', { name: 'Server request actions' }).getByRole('button', { name: 'Complete Request' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'completed on the server' })).toBeVisible()
  await nav(page, 'Month End').click()
  await expect(page.getByTestId('step-missing-info')).not.toContainText('client question is still open')
  await page.reload()
  await page.locator('label.client-switcher select').selectOption({ label: 'ABC Plumbing' })
  await nav(page, 'Transactions').click()
  await page.locator('.transaction-row').filter({ hasText: 'Adobe' }).click()
  await expect(links).toContainText('Completed')
  expect((await fake.store.get(scope, created.request.id))?.request.status).toBe('Completed')
})

test('blocks transaction and Month End views on request errors and recovers on retry', async ({ page }) => {
  const fake = new FakeClientRequests()
  fake.failLoads = true
  await mockApp(page, { clientRequests: fake })
  await page.goto('./')
  await page.locator('label.client-switcher select').selectOption({ label: 'ABC Plumbing' })
  await nav(page, 'Transactions').click()
  await expect(page.getByRole('alert')).toContainText('Client request server unavailable')
  await expect(page.locator('.transaction-row')).toHaveCount(0)
  await nav(page, 'Month End').click()
  await expect(page.getByRole('alert')).toContainText('Client request server unavailable')
  await expect(page.getByTestId('month-summary')).toHaveCount(0)
  fake.failLoads = false
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByTestId('month-summary')).toBeVisible()
})

test('hides stale Month End checks and actions until a changed period is reloaded', async ({ page }) => {
  await mockApp(page)
  await page.goto('./')
  await page.locator('label.client-switcher select').selectOption({ label: 'ABC Plumbing' })
  await nav(page, 'Month End').click()
  await expect(page.getByTestId('month-summary')).toBeVisible()
  let release = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/month-end/**', async (route) => {
    await gate
    await route.fallback()
  })
  try {
    await page.getByRole('group', { name: 'Accounting period' }).first().getByLabel('Month').selectOption('7')
    await expect(page.getByTestId('month-summary')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Approve and close/ })).toHaveCount(0)
  } finally {
    release()
  }
  await expect(page.getByTestId('month-summary')).toBeVisible()
  await expect(page.locator('.month-end-hero')).toContainText('JULY 2026')
})
