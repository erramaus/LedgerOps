import { expect, test, type Page } from '@playwright/test'
import { FakeMonthEnd, FakeReconciliations, mockApp } from './support'

const nav = (page: Page, name: RegExp) => page.locator('nav.main-nav').getByRole('button', { name })

async function start(page: Page) {
  const reconciliations = new FakeReconciliations()
  const monthEnd = new FakeMonthEnd(reconciliations)
  await mockApp(page, { reconciliations, monthEnd })
  reconciliations.seedDemo()
  await monthEnd.seedDemo()
  await page.goto('./')
  await nav(page, /Clients/).click()
  await expect(page.locator('article.full-client-card').first()).toBeVisible()
}

test.describe('Clients tab usability', () => {
  test('shows five demo cards with no repeated connection text and an available demo profile form', async ({ page }) => {
    await start(page)
    await expect(page.locator('article.full-client-card')).toHaveCount(5)
    await expect(page.getByText('Not connected (demo client)')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Add client/ })).toBeEnabled()
    await expect(page.getByText(/Profiles stay in this browser/)).toBeVisible()
    await expect(page.locator('article.full-client-card button')).toHaveCount(10)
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

test('Clients matches saved account counts on Reconcile for each company', async ({ page }) => {
  await start(page)
  await nav(page, /Reconcile/).click()
  const cards = page.getByTestId('recon-client-card')
  await expect(cards).toHaveCount(5)
  await expect(cards.locator('.account-card-details strong')).toHaveCount(20)
  const expected = await cards.evaluateAll(nodes => nodes.map(card => ({
    name: card.querySelector('.account-card-header strong')!.textContent!,
    labels: [...card.querySelectorAll('.account-card-details span')].map(item =>
      item.querySelector('strong')!.textContent + ' ' + item.querySelector('small')!.textContent
    ).filter(label => !label.startsWith('0 ')).sort(),
  })))
  await nav(page, /Clients/).click()
  for (const { name, labels } of expected) {
    const link = page.getByRole('button', { name: 'Open Reconcile for ' + name })
    await expect(link).toContainText(labels[0])
    expect((await link.innerText()).replace('→', '').trim().split(' · ').sort()).toEqual(labels)
  }
})

test('a failed reconciliation lookup affects only that client on both pages', async ({ page }) => {
  await mockApp(page)
  await page.route(/\/api\/reconciliations\?.*clientId=green-leaf-landscaping/, route => route.fulfill({ status: 503, json: {} }))
  await page.goto('./')
  await nav(page, /Clients/).click()
  await expect(page.locator('.reconcile-link').filter({ hasText: 'Unavailable' })).toHaveCount(1)
  await expect(page.locator('.reconcile-link').filter({ hasText: 'Not started' })).toHaveCount(4)
  await nav(page, /Reconcile/).click()
  await expect(page.getByTestId('recon-client-card').filter({ hasText: 'Green Leaf' })).toContainText('Unavailable')
  await expect(page.getByTestId('recon-client-card').filter({ hasText: 'Not started' })).toHaveCount(4)
})
