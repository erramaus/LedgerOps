import { expect, test, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { FakeClientRequests, mockApp } from './support'

const companies = [
  ['abc-plumbing', 'ABC Plumbing'],
  ['green-leaf-landscaping', 'Green Leaf Landscaping'],
  ['smith-construction', 'Smith Construction'],
  ['johnson-dental', 'Johnson Dental'],
  ['acme-consulting', 'Acme Consulting'],
] as const
const nav = (page: Page) => page.locator('nav.main-nav').getByRole('button', { name: /Client Requests/ })
const switcher = (page: Page) => page.locator('label.client-switcher select')
const cards = (page: Page) => page.getByTestId('request-card')

async function seed(fake: FakeClientRequests) {
  for (const [clientId, name] of companies) {
    const scope = { source: 'demo' as const, clientId }
    const created = await fake.store.create(scope, {
      requestType: 'Transaction Question', question: `Server question for ${name}`, priority: 'Medium',
      relatedTransaction: `Server transaction for ${name}`, dueDate: '2026-10-16',
    }, 'Waiting for Client', {})
    if (clientId === 'abc-plumbing') {
      await fake.store.change(scope, created.request.id, 1, {
        kind: 'message-added', sender: 'Simulated Client', message: 'A server response',
      }, {})
      await fake.store.saveDocument(scope, { name: 'Server statement metadata', type: 'Bank Statement' }, {})
    }
  }
}

async function open(page: Page, fake: FakeClientRequests) {
  await mockApp(page, { clientRequests: fake })
  await page.goto('./')
  await nav(page).click()
}

test.describe('server-backed client request reading', () => {
  test('loads all five clients once, filters, opens messages and survives refresh', async ({ page }) => {
    const fake = new FakeClientRequests()
    await seed(fake)
    await open(page, fake)
    await expect(cards(page)).toHaveCount(5)
    await expect(page.getByTestId('document-row').filter({ hasText: 'Server statement metadata' })).toContainText('Review not specified')
    for (const [, name] of companies) {
      const card = cards(page).filter({ hasText: `Server question for ${name}` })
      await expect(card).toHaveCount(1)
      await expect(card.getByTestId('request-client')).toHaveText(name)
    }
    await page.getByLabel('Search requests').fill('Server question for Smith')
    await expect(cards(page)).toHaveCount(1)
    await page.getByRole('button', { name: 'Reset Filters' }).click()
    await page.getByRole('button', { name: /^Client Responded/ }).click()
    await expect(cards(page)).toHaveCount(1)
    await expect(cards(page).first()).toContainText('Client Responded')
    await expect(cards(page).first()).toContainText('Oct 16, 2026')
    await cards(page).getByRole('button', { name: 'View Request' }).click()
    await expect(page.locator('.message-thread').getByText('A server response')).toBeVisible()
    await expect(page.getByText('Simulated Client', { exact: true })).toBeVisible()
    await expect(page.getByText(/Demo simulation only/)).toBeVisible()
    await expect(page.getByRole('region', { name: 'Server request actions' }).getByRole('button', { name: 'Complete Request' })).toBeEnabled()
    await page.reload()
    await nav(page).click()
    await expect(cards(page)).toHaveCount(5)
    expect(fake.writes).toEqual([])
  })

  test('loads only the selected client, then an empty client without legacy fixtures', async ({ page }) => {
    const fake = new FakeClientRequests()
    const scope = { source: 'demo' as const, clientId: 'smith-construction' }
    await fake.store.create(scope, { requestType: 'Custom Question', question: 'Only Smith record', priority: 'Low' }, 'Draft', {})
    await open(page, fake)
    await expect(cards(page)).toHaveCount(1)
    fake.reads.length = 0
    await switcher(page).selectOption({ label: 'Smith Construction' })
    await expect(cards(page)).toHaveCount(1)
    await expect(cards(page).first()).toContainText('Only Smith record')
    expect(fake.reads.every((path) => path.startsWith('/demo/smith-construction/'))).toBe(true)
    await switcher(page).selectOption({ label: 'ABC Plumbing' })
    await expect(page.getByText('No requests found.')).toBeVisible()
    await expect(cards(page)).toHaveCount(0)
    await expect(page.getByText('Home Depot', { exact: false })).toHaveCount(0)
  })

  test('does not show a late response from the previously selected client', async ({ page }) => {
    const fake = new FakeClientRequests()
    await seed(fake)
    await open(page, fake)
    await expect(cards(page)).toHaveCount(5)
    await page.route('**/api/client-requests/demo/abc-plumbing/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700))
      await route.fallback()
    })
    await switcher(page).selectOption({ label: 'ABC Plumbing' })
    await switcher(page).selectOption({ label: 'Smith Construction' })
    await expect(cards(page)).toHaveCount(1)
    await expect(cards(page).first()).toContainText('Server question for Smith Construction')
    await page.waitForTimeout(1000)
    await expect(cards(page)).toHaveCount(1)
    await expect(cards(page).first()).toContainText('Smith Construction')
  })

  test('reports errors and retries without showing local data', async ({ page }) => {
    const fake = new FakeClientRequests()
    await seed(fake)
    fake.failLoads = true
    await open(page, fake)
    await expect(page.getByRole('alert')).toContainText('Client request server unavailable')
    await expect(cards(page)).toHaveCount(0)
    fake.failLoads = false
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect(cards(page)).toHaveCount(5)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })

  test('shows loading instead of empty results while server responses are pending', async ({ page }) => {
    const fake = new FakeClientRequests()
    await seed(fake)
    await mockApp(page, { clientRequests: fake })
    await page.route('**/api/client-requests/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      await route.fallback()
    })
    await page.goto('./')
    await nav(page).click()
    await expect(page.getByRole('status').filter({ hasText: 'Loading client requests' })).toBeVisible()
    await expect(page.getByText('No requests found.')).toHaveCount(0)
    await expect(cards(page)).toHaveCount(5)
  })

  test('keeps QuickBooks and demo records separate', async ({ page }) => {
    const fake = new FakeClientRequests()
    await seed(fake)
    await fake.store.create({ source: 'quickbooks', clientId: 'quickbooks-sandbox' }, {
      requestType: 'Custom Question', question: 'Sandbox-only request', priority: 'Medium',
    }, 'Draft', {})
    await open(page, fake)
    await expect(cards(page)).toHaveCount(5)
    await page.locator('.global-source-area').getByRole('button', { name: 'QuickBooks Sandbox' }).click()
    await expect(cards(page)).toHaveCount(1)
    await expect(cards(page).first()).toContainText('Sandbox-only request')
    await expect(page.getByText('Server question for ABC Plumbing')).toHaveCount(0)
    await page.locator('.global-source-area').getByRole('button', { name: 'Demo Data' }).click()
    await expect(cards(page)).toHaveCount(5)
    await expect(page.getByText('Sandbox-only request')).toHaveCount(0)
  })

  test('keeps unsent editor data separate from the explicit session export', async ({ page }) => {
    const fake = new FakeClientRequests()
    await seed(fake)
    await open(page, fake)
    await expect(cards(page)).toHaveCount(5)
    await page.getByRole('button', { name: 'New Request' }).click()
    const composer = page.getByTestId('request-composer')
    await composer.getByLabel('Client').selectOption({ label: 'ABC Plumbing' })
    await composer.getByRole('textbox', { name: /Request message/ }).fill('Not saved')
    await expect(composer.getByRole('button', { name: 'Save Draft' })).toBeEnabled()
    await expect(composer.getByRole('button', { name: 'Send Request' })).toBeEnabled()
    await page.getByRole('button', { name: /^Simulated Client View/ }).click()
    await expect(page.getByRole('button', { name: /Send message to bookkeeper/ })).toBeDisabled()
    expect(fake.writes).toEqual([])
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export local requests and documents' }).click(),
    ])
    const exported = JSON.parse(await readFile((await download.path())!, 'utf8'))
    expect(exported.format).toBe('ledgerops-legacy-client-requests-session')
    expect(exported.requests.some((request: { question: string }) => request.question.startsWith('Server question'))).toBe(false)
  })
})
