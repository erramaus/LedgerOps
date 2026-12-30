import { expect, test, type Page } from '@playwright/test'
import { FakeMonthEnd, FakeReconciliations, mockApp } from './support'

const nav = (page: Page, name: RegExp) => page.locator('nav.main-nav').getByRole('button', { name })

async function start(page: Page) {
  const reconciliations = new FakeReconciliations()
  const monthEnd = new FakeMonthEnd(reconciliations)
  const harness = await mockApp(page, { reconciliations, monthEnd })
  reconciliations.seedDemo()
  await monthEnd.seedDemo()
  await page.goto('./')
  await expect(page.getByRole('heading', { name: /what needs your attention|here is what needs/i })).toBeVisible()
  return harness
}

test.describe('Dashboard usability', () => {
  for (const width of [320, 375, 390, 768, 1280]) {
    test(`keeps header controls within the viewport at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await start(page)
      const header = page.locator('.topbar')
      for (const screen of ['Dashboard', 'Clients', 'Payables', 'Reports']) {
        if (screen !== 'Dashboard') await nav(page, new RegExp(screen)).click()
        await expect(header.getByRole('button', { name: 'Get help' })).toBeVisible()
        const result = await header.evaluate((element) => {
          const headerBounds = element.getBoundingClientRect()
          const controls = [...element.querySelectorAll('h1, .client-switcher select, .data-source-switch button, .help-button')]
          const clipped = controls.flatMap((control) => {
            const bounds = control.getBoundingClientRect()
            if (bounds.left < headerBounds.left - 1 || bounds.right > Math.min(headerBounds.right, document.documentElement.clientWidth) + 1) {
              return [control.textContent?.trim() || control.getAttribute('aria-label') || control.tagName]
            }
            for (let parent = control.parentElement; parent && parent !== element; parent = parent.parentElement) {
              const style = getComputedStyle(parent)
              const parentBounds = parent.getBoundingClientRect()
              if (['hidden', 'clip', 'auto', 'scroll'].includes(style.overflowX)
                && (bounds.left < parentBounds.left - 1 || bounds.right > parentBounds.right + 1)) {
                return [control.textContent?.trim() || control.tagName]
              }
            }
            return []
          })
          return { count: controls.length, clipped }
        })
        expect(result.count, screen).toBe(5)
        expect(result.clipped, screen).toEqual([])
      }
    })
  }

  for (const width of [601, 760, 761, 1024, 1280, 1440, 1920]) {
    test(`keeps the desktop sidebar beside the workspace at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await start(page)
      const sidebar = page.locator('.sidebar')
      const navigation = page.getByRole('navigation', { name: 'Main navigation' })
      const main = page.locator('.main-content')
      const sidebarBox = await sidebar.boundingBox()
      const mainBox = await main.boundingBox()
      expect(sidebarBox).not.toBeNull()
      expect(mainBox).not.toBeNull()
      expect(mainBox!.x).toBeCloseTo(sidebarBox!.x + sidebarBox!.width, 0)
      expect(mainBox!.y).toBeCloseTo(sidebarBox!.y, 0)
      await expect(navigation).toHaveCSS('display', 'grid')
      await expect(sidebar).toHaveCSS('background-color', 'rgb(33, 66, 30)')
      const overflow = await navigation.evaluate((element) => element.scrollWidth - element.clientWidth)
      expect(overflow).toBe(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1)
      await navigation.getByRole('button', { name: 'Clients' }).click()
      await expect(page.getByRole('heading', { name: 'Clients', exact: true }).first()).toBeVisible()
    })
  }

  for (const width of [320, 375, 600]) {
    test(`wraps mobile navigation without a horizontal scrollbar at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await start(page)
      const sidebar = page.locator('.sidebar')
      const navigation = page.getByRole('navigation', { name: 'Main navigation' })
      const main = page.locator('.main-content')
      const sidebarBox = await sidebar.boundingBox()
      const mainBox = await main.boundingBox()
      expect(sidebarBox).not.toBeNull()
      expect(mainBox).not.toBeNull()
      expect(mainBox!.y).toBeGreaterThanOrEqual(sidebarBox!.y + sidebarBox!.height)
      await expect(navigation).toHaveCSS('flex-wrap', 'wrap')
      const overflow = await navigation.evaluate((element) => element.scrollWidth - element.clientWidth)
      expect(overflow).toBe(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1)
      await navigation.getByRole('button', { name: 'Clients' }).click()
      await expect(page.getByRole('heading', { name: 'Clients', exact: true }).first()).toBeVisible()
    })
  }

  for (const width of [320, 375, 601, 768, 1024, 1280, 1440, 1920]) {
    test(`keeps main sections within the viewport at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await start(page)
      await page.route('**/api/local-ledger/clients', (route) => route.fulfill({ json: { accountType: 'bookkeeper', clients: [] } }))
      const navigation = page.getByRole('navigation', { name: 'Main navigation' })
      const failures: string[] = []
      for (const name of ['Dashboard', 'Clients', 'Inbox', 'Bookkeeping Review', 'Transactions', 'Reconcile', 'Receivables', 'Payables', 'Reports', 'Month End', 'Client Requests', 'Settings', 'Accounting Workspace']) {
        await navigation.getByRole('button', { name, exact: false }).click()
        await expect(navigation.getByRole('button', { name, exact: false })).toHaveClass(/active/)
        await expect(page.locator('main h1')).toBeVisible()
        if (name === 'Clients') await expect(page.getByLabel('Search clients')).toBeVisible()
        if (name === 'Accounting Workspace') await expect(page.locator('main > .page-content')).toBeVisible()
        if (name === 'Reports' && width === 768) {
          expect((await page.locator('.welcome-row > div').first().boundingBox())!.width).toBeGreaterThan(250)
        }
        const overflow = await page.evaluate(() => {
          const width = document.documentElement.clientWidth
          const amount = document.documentElement.scrollWidth - width
          const elements = amount > 1 ? [...document.querySelectorAll('main *')].filter((element) => element.getBoundingClientRect().right > width + 1).slice(-5).map((element) => `${element.tagName.toLowerCase()}.${element.className}`) : []
          return { amount, elements }
        })
        if (overflow.amount > 1) failures.push(`${name}: ${overflow.amount}px of page overflow (${overflow.elements.join(', ')})`)
      }
      await navigation.getByRole('button', { name: 'Dashboard', exact: false }).click()
      await page.locator('label.client-switcher select').selectOption({ label: 'ABC Plumbing' })
      const clientOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      if (clientOverflow > 1) failures.push(`Selected client dashboard: ${clientOverflow}px of page overflow`)
      await navigation.getByRole('button', { name: 'Accounting Workspace', exact: false }).click()
      await expect(page.getByRole('heading', { name: 'Chart of accounts' })).toBeVisible()
      const accountingOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      if (accountingOverflow > 1) failures.push(`Selected accounting workspace: ${accountingOverflow}px of page overflow`)
      expect(failures).toEqual([])
    })
  }

  test('long unavailable values fit inside dashboard metric cards', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 })
    await start(page)
    const overflow = await page.locator('.metric-group .metric-card strong').evaluateAll((values) => values.map((value) => {
      value.textContent = 'Not available'
      return value.scrollWidth - value.clientWidth
    }))
    expect(overflow.length).toBe(9)
    expect(overflow.every((amount) => amount <= 1)).toBe(true)
  })

  test('summary cards are grouped, keep all nine metrics, and open the matching tab', async ({ page }) => {
    await start(page)
    for (const group of ['Clients', 'Review work', 'Money and priorities']) {
      await expect(page.locator('.metric-group-title', { hasText: new RegExp(`^${group}$`) })).toBeVisible()
    }
    await expect(page.locator('.metrics-grid button.metric-card')).toHaveCount(9)

    const cases: [string, RegExp][] = [
      ['Transactions to review', /Transactions/],
      ['Reconciliation issues', /Reconcile/],
      ['Overdue invoices', /Receivables/],
      ['Overdue bills', /Payables/],
      ['Client questions', /Client Requests/],
      ['Month ends open', /Month End/],
      ['High priority', /Inbox/],
    ]
    for (const [label, tab] of cases) {
      await nav(page, /Dashboard/).click()
      await page.locator('button.metric-card').filter({ has: page.locator('.metric-label', { hasText: new RegExp(`^${label}$`) }) }).click()
      await expect(nav(page, tab)).toHaveClass(/active/)
    }
  })

  test("Today's work is prominent, urgent-first, and uses descriptive buttons with relative due dates", async ({ page }) => {
    await start(page)
    const work = page.locator('.work-panel')
    await expect(work).toHaveClass(/work-panel-primary/)
    const actions = await work.locator('.task-action').allInnerTexts()
    expect(actions.length).toBeGreaterThan(0)
    for (const text of actions) expect(text.replace('→', '').trim().length).toBeGreaterThan(4)
    expect(actions.join(' ')).toMatch(/Review (Transaction|Bill|Invoice)|Open Request/)

    const priorities = await work.locator('.priority-badge').allInnerTexts()
    const rank = { High: 0, Medium: 1, Low: 2 } as Record<string, number>
    expect(priorities.map((p) => rank[p])).toEqual([...priorities.map((p) => rank[p])].sort((a, b) => a - b))

    const dueLabels = await work.locator('.due-label').allInnerTexts()
    for (const label of dueLabels) expect(label).toMatch(/^(Overdue by \d+ days?|Due today|Due tomorrow|Due in \d+ days)$/)
    // The real date stays available next to the relative label.
    if (dueLabels.length > 0) await expect(work.locator('.review-card-footer').filter({ has: page.locator('.due-label') }).first()).toContainText(/Due [A-Z][a-z]{2} \d{1,2}, \d{4}/)
  })

  test("a task card still opens its workflow", async ({ page }) => {
    await start(page)
    await page.locator('.work-panel .review-card').first().click()
    await expect(page.locator('.work-panel')).toHaveCount(0)
  })

  test('Your clients shows text status and outstanding counts, and selecting a client works', async ({ page }) => {
    await start(page)
    const cards = page.locator('.client-summary .client-card')
    await expect(cards).toHaveCount(5)
    await expect(page.locator('.status-dot')).toHaveCount(0)
    for (const card of await cards.all()) {
      await expect(card.locator('.client-status')).toHaveText(/^(All clear|Needs attention)$/)
      await expect(card).toContainText(/No outstanding tasks|\d+ outstanding tasks?/)
      await expect(card.locator('.task-action')).toContainText('Open')
    }
    await page.locator('.client-summary .client-card').filter({ hasText: 'Smith Construction' }).click()
    await expect(page.locator('label.client-switcher select')).toHaveValue(/.+/)
    await expect(page.locator('label.client-switcher select option:checked')).toHaveText('Smith Construction')
  })

  test('switching to QuickBooks Sandbox keeps the clickable cards and never fabricates a 0 for the demo figure', async ({ page }) => {
    await start(page)
    await page.getByRole('button', { name: /QuickBooks Sandbox/ }).first().click()
    const card = page.locator('.metrics-grid button.metric-card').filter({ has: page.locator('.metric-label', { hasText: /^Transactions to review$/ }) })
    await expect(card).toBeVisible()
    await expect(card.locator('strong')).not.toHaveText('0')
  })
})
