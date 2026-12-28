import { test, expect, type Page } from '@playwright/test'
import { mockApp } from './support'

const nav = (page: Page, name: string) => page.locator('.main-nav').getByRole('button', {name: new RegExp(name + '$')}).click()
const picker = (page: Page) => page.locator('.client-switcher select')
test.beforeEach(async ({ page }) => {
  await mockApp(page)
  await page.goto('./')
  await expect(picker(page)).toBeVisible()
})

test('All clients opens a picker, and each client percentage matches the actual checklist', async ({ page }) => {
  await page.getByRole('button', { name: /Month ends open/ }).click()
  await expect(page.getByRole('heading', { name: 'Choose a client for Month End' })).toBeVisible()
  await expect(page.getByTestId('month-summary')).toHaveCount(0)
  for (const name of ['ABC Plumbing', 'Green Leaf Landscaping']) {
    await page.getByRole('button', { name: 'Open Month End for ' + name, exact: false }).click()
    await expect(picker(page).locator('option:checked')).toHaveText(name)
    await expect(page.locator('.month-end-hero')).toContainText(name.toUpperCase())
    await expect(page.getByTestId('month-summary')).toBeVisible()
    const complete = await page.locator('li.me-step [data-testid^="status-"]').filter({hasText:/^Complete$/}).count()
    await expect(page.getByTestId('month-summary')).toContainText(complete + ' of 9 checks complete')
    await picker(page).selectOption({ label: 'All clients' })
    await expect(page.getByTestId('month-summary')).toHaveCount(0)
    await nav(page, 'Clients')
    const card = page.locator('article.full-client-card').filter({ has: page.locator('.card-link', { hasText: name }) })
    await expect(card.locator('.client-card-progress strong')).toHaveText(Math.round(100 * complete / 9) + '%')
    await nav(page, 'Month End')
  }
})

test('aggregate labels and transaction counts follow the current client', async ({ page }) => {
  const metric = page.locator('button.metric-card').filter({hasText:'Transactions to review'})
  const count = await metric.locator('strong').innerText()
  await metric.click()
  await expect(page.locator('.attention-summary strong')).toHaveText(count)
  for (const name of ['Receivables', 'Payables', 'Client Requests']) {
    await nav(page, name)
    const header = page.locator('.welcome-row p').first()
    await expect(header).toContainText('All clients')
    await expect(header).not.toContainText('ABC Plumbing')
    await picker(page).selectOption({ label: 'Green Leaf Landscaping' })
    await expect(header).toContainText('Green Leaf Landscaping')
    await picker(page).selectOption({ label: 'All clients' })
  }
})

test('demo profiles can be added, edited and reopened without accessing sample books', async ({ page }) => {
  await nav(page, 'Clients')
  await page.getByRole('button', {name:/Add client/}).click()
  const input = page.getByLabel('Company name')
  await input.fill(' abc  plumbing ')
  await page.getByText('Save client').click()
  await expect(page.getByRole('alert')).toContainText('already exists')
  await input.fill('Sample Shop')
  await page.getByText('Save client').click()
  await expect(page.getByRole('heading', {name:'Sample Shop'})).toBeVisible()
  await page.getByText('Edit profile').click()
  await input.fill('New Shop')
  await page.getByText('Save client').click()
  await expect(picker(page).locator('option:checked')).toContainText('New Shop')
  await page.reload()
  await picker(page).selectOption({label:'New Shop (profile only)'})
  await nav(page, 'Receivables')
  await expect(page.getByText(/no connected books/)).toBeVisible()
  await expect(page.locator('.finance-list-row')).toHaveCount(0)
  await nav(page, 'Clients')
  await expect(page.getByRole('button', {name:/New Shop/})).toBeVisible()
})

test('invalid saved profiles report an error without overwriting browser data', async ({ page }) => {
  const key = 'ledgerops.demo.profiles.v1:e2e|user'
  await page.evaluate((storageKey) => localStorage.setItem(storageKey, '{invalid'), key)
  await page.reload()
  await nav(page, 'Clients')
  await expect(page.getByRole('alert')).toContainText('Could not load demo profiles')
  await expect(page.getByRole('button', { name: /Add client/ })).toBeDisabled()
  expect(await page.evaluate((storageKey) => localStorage.getItem(storageKey), key)).toBe('{invalid')
})

for (const width of [320, 390, 768, 1280]) {
  test('forest green controls and client picker fit at ' + width, async ({page}) => {
    await page.setViewportSize({ width, height: 850 })
    await expect(page.locator('.sidebar')).toHaveCSS('background-color', 'rgb(33, 66, 30)')
    const action = page.getByRole('button', {name:/Open Inbox/})
    await expect(action).toHaveCSS('color','rgb(255, 255, 255)')
    await expect(action).toHaveCSS('background-color','rgb(33, 66, 30)')
    await nav(page,'Month End')
    await expect(page.locator('.month-client-picker button')).toHaveCount(5)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await nav(page,'Clients')
    await page.getByRole('button',{name:/Add client/}).click()
    await expect(page.getByLabel('Company name')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  })
}
