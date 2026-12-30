import { expect, test, type Page } from '@playwright/test'
import { FakeMonthEnd, FakeReconciliations, mockApp } from './support'

const nav = (page: Page, name: RegExp) => page.locator('nav.main-nav').getByRole('button', { name })

async function start(page: Page, accountType: 'bookkeeper' | 'business' = 'bookkeeper') {
  const reconciliations = new FakeReconciliations()
  const monthEnd = new FakeMonthEnd(reconciliations)
  await mockApp(page, { reconciliations, monthEnd })
  await page.route('**/api/local-ledger/clients', (route) => route.fulfill({ json: { accountType, clients: [] } }))
  reconciliations.seedDemo()
  await monthEnd.seedDemo()
  await page.goto('./')
  await nav(page, /Clients/).click()
  await expect(page.locator('article.full-client-card').first()).toBeVisible()
}

test.describe('Clients tab usability', () => {
  test('shows an initial client-loading error and retries', async ({ page }) => {
    await start(page)
    let attempts = 0
    let serviceAvailable = false
    await page.route('**/api/local-ledger/clients', (route) => {
      attempts++
      return !serviceAvailable
        ? route.fulfill({ status: 503, json: { error: 'Fictional client service unavailable.' } })
        : route.fulfill({ json: { accountType: 'bookkeeper', clients: [] } })
    })
    await page.reload()
    await nav(page, /Clients/).click()
    await expect(page.getByRole('alert')).toContainText('Fictional client service unavailable.')
    serviceAvailable = true
    const previousAttempts = attempts
    await page.getByRole('button', { name: 'Retry loading clients' }).click()
    await expect(page.getByRole('button', { name: /Add Client/ })).toBeEnabled()
    expect(attempts).toBeGreaterThan(previousAttempts)
  })

  test('recovers a saved client after setup fails without creating it again', async ({ page }) => {
    await start(page)
    const client = {
      id: 'c0ffee00-0000-4000-8000-000000000001', firmId: 'c0ffee00-0000-4000-8000-000000000002',
      name: 'Recovery Client', contactName: '', email: '', phone: '', businessType: '', notes: '',
      accountingSoftware: 'none', archived: false, version: 1,
    }
    let created = false
    let createAttempts = 0
    let setupAttempts = 0
    let listAvailable = true
    await page.route('**/api/local-ledger/clients', (route) => {
      if (route.request().method() === 'POST') {
        createAttempts++
        created = true
        listAvailable = false
        return route.fulfill({ status: 503, json: {
          code: 'BOOKS_INITIALIZATION_FAILED', error: 'The client was saved, but books could not be initialized.', client,
        } })
      }
      if (!listAvailable) return route.fulfill({ status: 404 })
      return route.fulfill({ json: { accountType: 'bookkeeper', clients: created ? [client] : [] } })
    })
    await page.route(`**/api/local-ledger/clients/${client.id}/initialize`, (route) => {
      setupAttempts++
      return route.fulfill({ json: { booksReady: true } })
    })
    await page.getByRole('button', { name: /Add Client/ }).click()
    await page.getByLabel('Business name').fill(client.name)
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Skip for now' }).click()
    await page.getByRole('button', { name: 'Save Client & Open Books' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('alert')).toContainText('The client was saved')
    await expect(page.getByRole('alert')).toContainText('client list could not be refreshed')
    await expect(page.getByText('Setup is incomplete for Recovery Client.')).toBeVisible()
    listAvailable = true
    await page.getByRole('button', { name: 'Retry loading clients' }).click()
    await expect(page.locator('.local-client-card').filter({ hasText: client.name })).toBeVisible()
    await page.getByRole('button', { name: 'Retry setup' }).click()
    await expect.poll(() => setupAttempts).toBe(1)
    expect(createAttempts).toBe(1)
  })

  test('checks the client list after an uncertain save instead of offering an immediate duplicate', async ({ page }) => {
    await start(page)
    const client = {
      id: 'c0ffee00-0000-4000-8000-000000000003', firmId: 'c0ffee00-0000-4000-8000-000000000002',
      name: 'Uncertain Client', contactName: '', email: '', phone: '', businessType: '', notes: '',
      accountingSoftware: 'none', archived: false, version: 1,
    }
    let saved = false
    await page.route('**/api/local-ledger/clients', (route) => {
      if (route.request().method() === 'POST') {
        saved = true
        return route.abort('failed')
      }
      return route.fulfill({ json: { accountType: 'bookkeeper', clients: saved ? [client] : [] } })
    })
    await page.getByRole('button', { name: /Add Client/ }).click()
    await page.getByLabel('Business name').fill(client.name)
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Skip for now' }).click()
    await page.getByRole('button', { name: 'Save Client & Open Books' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('alert')).toContainText('Check the client list')
    await expect(page.locator('.local-client-card').filter({ hasText: client.name })).toBeVisible()
  })

  test('shows five demo cards and opens the Bookkeeper client setup wizard', async ({ page }) => {
    await start(page)
    await expect(page.locator('article.full-client-card')).toHaveCount(5)
    await expect(page.getByText('Not connected (demo client)')).toHaveCount(0)
    await expect(page.locator('article.full-client-card button')).toHaveCount(10)
    await page.getByRole('button', { name: /Add Client/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Add Client' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Step 1 of 4')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled()
    await dialog.getByLabel('Business name').fill('Fictional Client')
    await dialog.getByRole('button', { name: 'Continue' }).click()
    await expect(dialog.getByText('Which accounting software does this business use?')).toBeVisible()
    await expect(dialog.getByLabel('QuickBooks Online')).toBeVisible()
  })

  test('explains why client onboarding is unavailable in a Business workspace', async ({ page }) => {
    await start(page, 'business')
    const addClient = page.getByRole('button', { name: /Add Client/ })
    await expect(addClient).toBeDisabled()
    await expect(addClient).toHaveCSS('background-color', 'rgb(225, 231, 225)')
    await expect(page.getByText(/Business workspace allows one active company/)).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Add Client' })).toHaveCount(0)
  })

  test('distinguishes client archive actions from ordinary actions', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 })
    await start(page)
    await page.route('**/api/local-ledger/clients', (route) => route.fulfill({ json: {
      accountType: 'bookkeeper',
      clients: [{
        id: 'c0ffee00-0000-4000-8000-000000000001', firmId: 'c0ffee00-0000-4000-8000-000000000002',
        name: 'Fictional Client', contactName: '', email: '', phone: '', businessType: '', notes: '',
        accountingSoftware: 'none', archived: false, version: 1,
      }],
    } }))
    await page.reload()
    await nav(page, /Clients/).click()
    const searchFits = await page.getByLabel('Search clients').evaluate((input) =>
      input.getBoundingClientRect().right <= (input.parentElement?.getBoundingClientRect().right ?? 0) + 1)
    expect(searchFits).toBe(true)
    const client = page.locator('.local-client-card').filter({ hasText: 'Fictional Client' })
    await expect(client).toHaveCSS('flex-direction', 'column')
    await expect(client.getByRole('button', { name: 'Open Books' })).toHaveCSS('background-color', 'rgb(33, 66, 30)')
    const edit = client.getByRole('button', { name: 'Edit' })
    await expect(edit).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(edit).toHaveCSS('color', 'rgb(33, 66, 30)')
    await edit.click()
    await expect(page.getByRole('dialog', { name: 'Edit Client' })).toBeVisible()
    await page.getByRole('button', { name: 'Close', exact: true }).click()
    const archive = client.getByRole('button', { name: 'Archive' })
    await expect(archive).toHaveCSS('background-color', 'rgb(165, 49, 49)')
    await expect(archive).toHaveCSS('color', 'rgb(255, 255, 255)')
    await archive.hover()
    await expect(archive).toHaveCSS('background-color', 'rgb(128, 38, 38)')
    await archive.click()
    await expect(page.getByRole('button', { name: 'Confirm archive' })).toHaveCSS('background-color', 'rgb(165, 49, 49)')
  })

  test('clicking anywhere on a card selects the client and the selection persists', async ({ page }) => {
    await start(page)
    const card = page.locator('article.full-client-card').nth(1)
    const name = (await card.locator('.card-link').innerText()).trim()
    await card.click({ position: { x: 5, y: 5 }, force: true })
    await expect(nav(page, /Dashboard/)).toHaveClass(/active/)
    await expect(page.getByLabel('Client').locator('option:checked')).toHaveText(name)
    await nav(page, /Transactions/).click()
    await expect(page.getByLabel('Client').locator('option:checked')).toHaveText(name)
  })

  test('reconciliation link opens Reconcile for that client', async ({ page }) => {
    await start(page)
    await page.locator('article.full-client-card').first().locator('.reconcile-link').click()
    await expect(nav(page, /Reconcile/)).toHaveClass(/active/)
  })

  test('attention and month-end are separate statuses', async ({ page }) => {
    await start(page)
    const card = page.locator('article.full-client-card').first()
    await expect(card.locator('.status-badge')).toHaveText(/open bookkeeping item|No open bookkeeping items/)
    await expect(card.locator('.client-card-progress small')).toHaveText(/Month-end:/)
    await expect(page.getByText('On track')).toHaveCount(0)
  })

  test('period is labelled and historical', async ({ page }) => {
    await start(page)
    const card = page.locator('article.full-client-card').first()
    await expect(card).toContainText('Period: August 2026')
    await expect(card).toContainText('Historical period')
  })
})
