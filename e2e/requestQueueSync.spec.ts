import { expect, test, type Page } from '@playwright/test'
import { FakeClientRequests, mockApp } from './support'

const nav = (page: Page, name: string) => page.locator('nav.main-nav').getByRole('button', { name: new RegExp(name) })
const questionCount = (page: Page) => page.locator('.metric-card').filter({ has: page.locator('.metric-label', { hasText: /^Client questions$/ }) }).locator('strong')
const requestFilter = (page: Page) => page.locator('.filter-row').getByRole('button', { name: /^Client Requests/ })
const actions = (page: Page) => page.getByRole('region', { name: 'Server request actions' })

test('synchronizes server requests across Dashboard, Inbox, details and refresh', async ({ page }) => {
  const fake = new FakeClientRequests()
  const abc = { source: 'demo' as const, clientId: 'abc-plumbing' }
  const smith = { source: 'demo' as const, clientId: 'smith-construction' }
  const created = await fake.store.create(abc, { requestType: 'Transaction Question', question: 'ABC server question', priority: 'High' }, 'Waiting for Client', {})
  await fake.store.create(smith, { requestType: 'Custom Question', question: 'Smith server question', priority: 'Low' }, 'Waiting for Client', {})
  await mockApp(page, { clientRequests: fake })
  await page.goto('./')
  await expect(questionCount(page)).toHaveText('2')
  await nav(page, 'Inbox').click()
  await expect(requestFilter(page).locator('span')).toHaveText('2')
  await requestFilter(page).click()
  await expect(page.locator('.inbox-row')).toHaveCount(2)
  await expect(page.locator('.inbox-row').filter({ hasText: 'ABC server question' })).toContainText('ABC Plumbing')
  await expect(page.locator('.inbox-row').filter({ hasText: 'Smith server question' })).toContainText('Smith Construction')
  await page.locator('.inbox-row').filter({ hasText: 'ABC server question' }).getByRole('button', { name: 'Open Request' }).click()
  await expect(actions(page)).toBeVisible()
  await expect(page.locator('label.client-switcher select option:checked')).toHaveText('ABC Plumbing')
  await actions(page).getByRole('button', { name: 'Complete Request' }).click()
  await expect(actions(page).getByRole('status')).toContainText('completed')
  await nav(page, 'Dashboard').click()
  await expect(page.locator('.status-list').filter({ hasText: 'Client questions' })).toContainText('None')
  await nav(page, 'Inbox').click()
  await expect(requestFilter(page).locator('span')).toHaveText('0')
  await page.locator('label.client-switcher select').selectOption({ label: 'All clients' })
  await expect(requestFilter(page).locator('span')).toHaveText('1')
  await page.reload()
  await expect(questionCount(page)).toHaveText('1')
  expect((await fake.store.get(abc, created.request.id))?.request.status).toBe('Completed')
})

test('shows request loading failures without legacy counts and retries successfully', async ({ page }) => {
  const fake = new FakeClientRequests()
  await fake.store.create({ source: 'demo', clientId: 'abc-plumbing' }, { requestType: 'Custom Question', question: 'Retry server question', priority: 'High' }, 'Waiting for Client', {})
  fake.failLoads = true
  await mockApp(page, { clientRequests: fake })
  await page.goto('./')
  await expect(page.getByRole('alert')).toContainText('Client request server unavailable')
  await expect(questionCount(page)).toHaveText('Not available')
  fake.failLoads = false
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(questionCount(page)).toHaveText('1')
  await nav(page, 'Inbox').click()
  await expect(requestFilter(page).locator('span')).toHaveText('1')
  await requestFilter(page).click()
  await expect(page.locator('.inbox-row')).toHaveCount(1)
  await expect(page.locator('.inbox-row')).toContainText('Retry server question')
})

test('reflects a simulated response in the Inbox without duplicating requests', async ({ page }) => {
  const fake = new FakeClientRequests()
  await fake.store.create({ source: 'demo', clientId: 'abc-plumbing' }, { requestType: 'Transaction Question', question: 'Response sync question', priority: 'Medium' }, 'Waiting for Client', {})
  await mockApp(page, { clientRequests: fake })
  await page.goto('./')
  await expect(questionCount(page)).toHaveText('1')
  await nav(page, 'Client Requests').click()
  await page.getByRole('button', { name: /Simulated Client View/ }).click()
  await page.getByTestId('request-card').filter({ hasText: 'Response sync question' }).getByRole('button', { name: 'View Request' }).click()
  await actions(page).getByLabel('Simulated response').fill('Server response')
  await actions(page).getByRole('button', { name: 'Send simulated response' }).click()
  await expect(actions(page).getByRole('status')).toContainText('Message saved')
  await nav(page, 'Inbox').click()
  await expect(requestFilter(page).locator('span')).toHaveText('1')
  await requestFilter(page).click()
  const row = page.locator('.inbox-row').filter({ hasText: 'Response sync question' })
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('Ready to review')
  await expect(row).toContainText('ABC Plumbing')
  await nav(page, 'Dashboard').click()
  await expect(page.locator('.status-list').filter({ hasText: 'Client questions' })).toContainText('1 open')
})

test('aggregates all five clients, scopes individual clients and retries an Inbox failure', async ({ page }) => {
  const fake = new FakeClientRequests()
  for (const [clientId, name] of [
    ['abc-plumbing', 'ABC Plumbing'], ['green-leaf-landscaping', 'Green Leaf Landscaping'],
    ['smith-construction', 'Smith Construction'], ['johnson-dental', 'Johnson Dental'], ['acme-consulting', 'Acme Consulting'],
  ]) {
    await fake.store.create({ source: 'demo', clientId }, { requestType: 'Custom Question', question: `Server item for ${name}`, priority: 'High' }, 'Waiting for Client', {})
  }
  await mockApp(page, { clientRequests: fake })
  let releaseLoads = () => {}
  const loadGate = new Promise<void>((resolve) => { releaseLoads = resolve })
  await page.route('**/api/client-requests/**', async (route) => {
    await loadGate
    await route.fallback()
  })
  await page.goto('./')
  try {
    await expect(page.getByRole('status').filter({ hasText: 'Loading client requests' })).toBeVisible()
    await expect(questionCount(page)).toHaveText('Not available')
  } finally {
    releaseLoads()
  }
  await expect(questionCount(page)).toHaveText('5')
  await nav(page, 'Inbox').click()
  await expect(requestFilter(page).locator('span')).toHaveText('5')
  await requestFilter(page).click()
  await expect(page.locator('.inbox-row')).toHaveCount(5)
  await page.locator('label.client-switcher select').selectOption({ label: 'Smith Construction' })
  await expect(requestFilter(page).locator('span')).toHaveText('1')
  await expect(page.locator('.inbox-row')).toHaveCount(1)
  await expect(page.locator('.inbox-row')).toContainText('Server item for Smith Construction')
  await nav(page, 'Client Requests').click()
  fake.failLoads = true
  await nav(page, 'Inbox').click()
  await expect(page.getByRole('alert')).toContainText('Client request server unavailable')
  await expect(requestFilter(page).locator('span')).toHaveText('Not available')
  await expect(page.locator('.inbox-row').filter({ hasText: 'Server item for Smith Construction' })).toHaveCount(0)
  fake.failLoads = false
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(requestFilter(page).locator('span')).toHaveText('1')
  await expect(page.locator('.inbox-row').filter({ hasText: 'Server item for Smith Construction' })).toHaveCount(1)
})
