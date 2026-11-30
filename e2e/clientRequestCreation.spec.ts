import { expect, test, type Page } from '@playwright/test'
import { FakeClientRequests, mockApp } from './support'

const nav = (page: Page, name: string) => page.locator('nav.main-nav').getByRole('button', { name })
const switcher = (page: Page) => page.locator('label.client-switcher select')
const cards = (page: Page) => page.getByTestId('request-card')
const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }

async function open(page: Page, fake: FakeClientRequests) {
  await mockApp(page, { clientRequests: fake })
  await page.goto('./')
  await nav(page, 'Client Requests').click()
  await expect(page.getByRole('heading', { name: 'New request' })).toBeVisible()
}

async function compose(page: Page, message: string, company = 'ABC Plumbing') {
  await page.getByRole('button', { name: /^(New Request|Resume Draft)$/ }).click()
  const form = page.getByTestId('request-composer')
  await form.getByLabel('Client').selectOption({ label: company })
  await form.getByRole('textbox', { name: /Request message/ }).fill(message)
  return form
}

test.describe('server-backed request creation', () => {
  test('requires a client and saves a verified draft that survives browser refresh', async ({ page }) => {
    const fake = new FakeClientRequests()
    await open(page, fake)
    await page.getByRole('button', { name: 'New Request' }).click()
    const form = page.getByTestId('request-composer')
    await form.getByRole('textbox', { name: /Request message/ }).fill('Please review the invoice.')
    await expect(form.getByRole('button', { name: 'Save Draft' })).toBeDisabled()
    await form.getByLabel('Client').selectOption({ label: 'ABC Plumbing' })
    await form.getByLabel('Related transaction or document (optional)').fill('INV-102')
    await form.getByRole('button', { name: 'Save Draft' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Draft saved for ABC Plumbing' })).toBeVisible()
    await expect(cards(page).filter({ hasText: 'Please review the invoice.' })).toContainText('Draft')
    const records = await fake.store.list(scope)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ status: 'Draft', relatedTransaction: 'INV-102', question: 'Please review the invoice.' })
    expect(fake.reads).toContain(`/demo/abc-plumbing/requests/${records[0].id}`)
    await page.reload()
    await nav(page, 'Client Requests').click()
    await expect(cards(page).filter({ hasText: 'Please review the invoice.' })).toHaveCount(1)
  })

  test('sends a new request only after confirmation and preserves client isolation', async ({ page }) => {
    const fake = new FakeClientRequests()
    await open(page, fake)
    const form = await compose(page, 'Please send the statement.', 'Smith Construction')
    await form.getByRole('button', { name: 'Send Request' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Request sent for Smith Construction' })).toBeVisible()
    await expect(cards(page).filter({ hasText: 'Please send the statement.' })).toContainText('Waiting for Client')
    expect(await fake.store.list(scope)).toHaveLength(0)
    expect(await fake.store.list({ source: 'demo', clientId: 'smith-construction' })).toHaveLength(1)
  })

  test('keeps unsaved editor data across tabs and handles a rejected save', async ({ page }) => {
    const fake = new FakeClientRequests()
    await open(page, fake)
    await compose(page, 'Keep this text.')
    await nav(page, 'Receivables').click()
    await nav(page, 'Client Requests').click()
    const form = page.getByTestId('request-composer')
    await expect(form.getByRole('textbox', { name: /Request message/ })).toHaveValue('Keep this text.')
    await page.route('**/api/client-requests/demo/abc-plumbing/requests', async (route) => {
      if (route.request().method() === 'POST') await route.fulfill({ status: 400, json: { error: 'Invalid request test.' } })
      else await route.fallback()
    })
    await form.getByRole('button', { name: 'Save Draft' }).click()
    await expect(page.getByRole('alert')).toContainText('Invalid request test')
    await expect(form.getByRole('textbox', { name: /Request message/ })).toHaveValue('Keep this text.')
    expect(await fake.store.list(scope)).toHaveLength(0)
    await page.unroute('**/api/client-requests/demo/abc-plumbing/requests')
    await form.getByRole('button', { name: 'Save Draft' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible()
    expect(await fake.store.list(scope)).toHaveLength(1)
  })

  test('prevents duplicates and keeps the original client when switching during a save', async ({ page }) => {
    const fake = new FakeClientRequests()
    await open(page, fake)
    await page.route('**/api/client-requests/demo/abc-plumbing/requests', async (route) => {
      if (route.request().method() === 'POST') await new Promise((resolve) => setTimeout(resolve, 600))
      await route.fallback()
    })
    const form = await compose(page, 'Only ABC owns this.')
    await form.getByRole('button', { name: 'Send Request' }).click()
    await expect(form.getByRole('button', { name: 'Send Request' })).toBeDisabled()
    await switcher(page).selectOption({ label: 'Smith Construction' })
    await expect(page.getByRole('status').filter({ hasText: 'Request sent for ABC Plumbing' })).toBeVisible()
    expect(await fake.store.list(scope)).toHaveLength(1)
    expect(await fake.store.list({ source: 'demo', clientId: 'smith-construction' })).toHaveLength(0)
    expect(fake.writes).toHaveLength(1)
    await switcher(page).selectOption({ label: 'All clients' })
    await expect(cards(page).filter({ hasText: 'Only ABC owns this.' })).toHaveCount(1)
  })

  test('finishes verification when navigating to another tab during a save', async ({ page }) => {
    const fake = new FakeClientRequests()
    await open(page, fake)
    await page.route('**/api/client-requests/demo/abc-plumbing/requests', async (route) => {
      if (route.request().method() === 'POST') await new Promise((resolve) => setTimeout(resolve, 600))
      await route.fallback()
    })
    const form = await compose(page, 'Continue saving across navigation.')
    await form.getByRole('button', { name: 'Save Draft' }).click()
    await nav(page, 'Receivables').click()
    await expect.poll(async () => (await fake.store.list(scope)).length).toBe(1)
    await nav(page, 'Client Requests').click()
    await expect(page.getByRole('status').filter({ hasText: 'Draft saved for ABC Plumbing' })).toBeVisible()
    await expect(cards(page).filter({ hasText: 'Continue saving across navigation.' })).toHaveCount(1)
    expect(fake.writes).toHaveLength(1)
  })

  test('does not repeat a confirmed create when the verification read fails', async ({ page }) => {
    const fake = new FakeClientRequests()
    await open(page, fake)
    let rejectVerification = true
    await page.route('**/api/client-requests/demo/abc-plumbing/requests/*', async (route) => {
      if (rejectVerification && route.request().method() === 'GET') await route.fulfill({ status: 503, json: { error: 'Read unavailable.' } })
      else await route.fallback()
    })
    const form = await compose(page, 'Verify before showing saved.')
    await form.getByRole('button', { name: 'Save Draft' }).click()
    await expect(page.getByRole('alert')).toContainText('accepted the request')
    await expect(form.getByRole('button', { name: 'Save Draft' })).toBeDisabled()
    await expect(form.getByRole('textbox', { name: /Request message/ })).toHaveValue('Verify before showing saved.')
    expect(await fake.store.list(scope)).toHaveLength(1)
    rejectVerification = false
    await page.getByRole('button', { name: 'Retry verification' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible()
    expect(fake.writes).toHaveLength(1)
  })

  test('blocks resubmission when the result of a create is unknown', async ({ page }) => {
    const fake = new FakeClientRequests()
    await open(page, fake)
    await page.route('**/api/client-requests/demo/abc-plumbing/requests', async (route) => {
      if (route.request().method() === 'POST') await route.abort()
      else await route.fallback()
    })
    const form = await compose(page, 'Unknown outcome.')
    await form.getByRole('button', { name: 'Send Request' }).click()
    await expect(page.getByRole('alert')).toContainText('did not confirm whether the request was created')
    await expect(form.getByRole('button', { name: 'Send Request' })).toBeDisabled()
    await expect(form.getByRole('textbox', { name: /Request message/ })).toHaveValue('Unknown outcome.')
    await page.getByRole('button', { name: 'Reload requests' }).click()
    await expect(page.getByRole('alert')).toContainText('did not confirm whether')
    await expect(page.getByRole('button', { name: 'I checked the server records; allow another submission' })).toBeVisible()
  })

  test('sends an existing draft with a version and requires reload after a stale conflict', async ({ page }) => {
    const fake = new FakeClientRequests()
    const created = await fake.store.create(scope, { requestType: 'Custom Question', question: 'A draft', priority: 'Medium' }, 'Draft', {})
    await open(page, fake)
    await cards(page).filter({ hasText: 'A draft' }).getByRole('button', { name: 'View Request' }).click()
    await expect(page.getByRole('button', { name: 'Send saved draft' })).toBeEnabled()
    await fake.store.change(scope, created.request.id, 1, { kind: 'status-changed', status: 'Draft' }, {})
    await page.getByRole('button', { name: 'Send saved draft' }).click()
    await expect(page.getByRole('alert')).toContainText('changed in another session')
    await expect(page.getByRole('button', { name: 'Send saved draft' })).toBeDisabled()
    await page.getByRole('button', { name: 'Reload requests' }).click()
    await expect(page.getByRole('button', { name: 'Send saved draft' })).toBeEnabled()
    await page.getByRole('button', { name: 'Send saved draft' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Request sent for ABC Plumbing' })).toBeVisible()
    expect((await fake.store.get(scope, created.request.id))?.request).toMatchObject({ version: 3, status: 'Waiting for Client' })
  })
})
