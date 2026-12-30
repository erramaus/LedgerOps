import { expect, test, type Page } from '@playwright/test'
import { mockApp } from './support'

async function expectStyledButtons(page: Page, screen: string) {
  const failures = await page.evaluate(() => {
    const selector = '.primary-button, .secondary-button, .help-button, .action-grid button'
    return [...document.querySelectorAll<HTMLButtonElement>(selector)].flatMap((button) => {
      if (button.matches(':disabled, .danger-button, .danger-text') || !button.getClientRects().length || getComputedStyle(button).visibility !== 'visible') return []
      const style = getComputedStyle(button)
      const errors = []
      if (style.backgroundColor !== 'rgb(33, 66, 30)' || style.color !== 'rgb(255, 255, 255)') {
        errors.push(`${button.textContent?.trim()}: ${style.backgroundColor} / ${style.color}`)
      }
      for (const icon of button.querySelectorAll('span, svg')) {
        if (getComputedStyle(icon).color !== 'rgb(255, 255, 255)') errors.push(`${button.textContent?.trim()}: icon is not white`)
      }
      return errors
    })
  })
  expect(failures, `${screen}: enabled action buttons must use the forest-green theme`).toEqual([])
}

async function expectReadableText(page: Page, screen: string) {
  const failures = await page.evaluate(() => {
    type Color = [number, number, number, number]
    const parse = (value: string): Color => {
      const parts = value.match(/[\d.]+/g)?.map(Number)
      if (!parts || parts.length < 3) throw new Error(`Unsupported computed color: ${value}`)
      return [parts[0], parts[1], parts[2], parts[3] ?? 1]
    }
    const blend = (foreground: Color, background: Color): Color => [
      foreground[0] * foreground[3] + background[0] * (1 - foreground[3]),
      foreground[1] * foreground[3] + background[1] * (1 - foreground[3]),
      foreground[2] * foreground[3] + background[2] * (1 - foreground[3]),
      1,
    ]
    const luminance = (color: Color) => {
      const [r, g, b] = color.slice(0, 3).map((value) => {
        const channel = value / 255
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const results: string[] = []
    const check = (element: Element, text: string, style: CSSStyleDeclaration) => {
      if (!text.trim() || element.closest('[aria-hidden="true"], :disabled, fieldset:disabled')
        || !element.getClientRects().length || style.visibility !== 'visible') return
      const ancestors: Element[] = []
      for (let node: Element | null = element; node; node = node.parentElement) ancestors.push(node)
      let background: Color = [255, 255, 255, 1]
      for (const node of ancestors.reverse()) background = blend(parse(getComputedStyle(node).backgroundColor), background)
      const foreground = blend(parse(style.color), background)
      const a = luminance(foreground)
      const b = luminance(background)
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      const size = parseFloat(style.fontSize)
      const large = size >= 24 || (size >= 18.667 && Number(style.fontWeight) >= 700)
      const required = large ? 3 : 4.5
      if (ratio + 0.001 < required) {
        results.push(`${element.tagName.toLowerCase()}.${element.className.toString().replace(/\s+/g, '.')} "${text.trim().slice(0, 45)}" ${ratio.toFixed(2)}:1 (${style.color})`)
      }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (node.parentElement) check(node.parentElement, node.textContent ?? '', getComputedStyle(node.parentElement))
    }
    for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea')) {
      if (field.value) check(field, field.value, getComputedStyle(field))
      else if (field.placeholder) check(field, field.placeholder, getComputedStyle(field, '::placeholder'))
    }
    for (const field of document.querySelectorAll<HTMLSelectElement>('select')) {
      check(field, field.selectedOptions[0]?.textContent ?? '', getComputedStyle(field))
    }
    return [...new Set(results)]
  })
  expect(failures, `${screen}: visible text must meet WCAG AA contrast`).toEqual([])
}

test('navigation and core pages use readable text contrast', async ({ page }) => {
  await mockApp(page)
  await page.route('**/api/local-ledger/clients', (route) => route.fulfill({ status: 404 }))
  await page.route('**/api/local-ledger/company', (route) => route.fulfill({ status: 404 }))
  await page.goto('./')
  const navigation = page.getByRole('navigation', { name: 'Main navigation' })
  await expect(navigation).toBeVisible()
  await expect(page.locator('.sidebar')).toHaveCSS('background-color', 'rgb(33, 66, 30)')
  await expect(page.locator('.brand-mark')).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expect(page.locator('.workspace-label')).toHaveCSS('color', 'rgb(217, 221, 224)')
  const source = page.getByLabel('Account data source')
  await expect(source.getByRole('button', { name: 'Demo Data' })).toHaveCSS('box-shadow', /rgb\(242, 200, 117\)/)
  await expect(source.getByRole('button', { name: 'QuickBooks Sandbox' })).toHaveCSS('box-shadow', 'none')
  await expect(page.getByRole('button', { name: /Open Inbox/ })).toHaveCSS('background-color', 'rgb(33, 66, 30)')
  await expect(navigation.getByRole('button', { name: 'Clients' })).toHaveCSS('color', 'rgb(217, 221, 224)')
  await expect(navigation.getByRole('button', { name: 'Dashboard' })).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expectReadableText(page, 'Dashboard')
  await expectStyledButtons(page, 'Dashboard')
  for (const name of ['Clients', 'Inbox', 'Bookkeeping Review', 'Transactions', 'Reconcile', 'Receivables', 'Payables', 'Reports', 'Month End', 'Client Requests', 'Settings']) {
    await navigation.getByRole('button', { name, exact: false }).click()
    await expect(page.getByRole('heading', { name, exact: true }).first()).toBeVisible()
    await page.mouse.move(0, 0)
    await expectReadableText(page, name)
    await expectStyledButtons(page, name)
  }
})

test('filter buttons use brand colors and show their selected state', async ({ page }) => {
  await mockApp(page)
  await page.goto('./')
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Transactions' }).click()
  await page.mouse.move(0, 0)
  const filters = page.locator('.filter-row[aria-label="Status filters"]')
  const selected = filters.locator('button').first()
  const other = filters.locator('button').nth(1)
  await expect(selected).toHaveAttribute('aria-pressed', 'true')
  await expect(other).toHaveAttribute('aria-pressed', 'false')
  await expect(selected).toHaveCSS('background-color', 'rgb(33, 66, 30)')
  await expect(selected).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expect(selected).toHaveCSS('box-shadow', /rgb\(242, 200, 117\)/)
  await expect(other).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(other).toHaveCSS('color', 'rgb(33, 66, 30)')
  await expect(other).toHaveCSS('box-shadow', 'none')
  await other.hover()
  await expect(other).toHaveCSS('background-color', 'rgb(229, 244, 235)')
  await other.click()
  await expect(other).toHaveAttribute('aria-pressed', 'true')
  await expect(other).toHaveCSS('box-shadow', /rgb\(242, 200, 117\)/)
  await expect(selected).toHaveAttribute('aria-pressed', 'false')
})

test('client card actions remain compact, readable links and navigate', async ({ page }) => {
  await mockApp(page)
  await page.goto('./')
  const navigation = page.getByRole('navigation', { name: 'Main navigation' })
  await navigation.getByRole('button', { name: 'Clients' }).click()
  const action = page.locator('.card-action').first()
  await expect(action).toBeVisible()
  await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(action).toHaveCSS('color', 'rgb(33, 66, 30)')
  await expect(action).toHaveCSS('text-decoration-line', 'underline')
  await action.click()
  await expect(navigation.getByRole('button', { name: 'Reconcile' })).toHaveClass(/active/)
})

test('accounting workspace and onboarding form use readable text contrast', async ({ page }) => {
  await mockApp(page)
  await page.route('**/api/local-ledger/clients', (route) => route.fulfill({ json: { accountType: 'bookkeeper', clients: [] } }))
  await page.goto('./')
  const navigation = page.getByRole('navigation', { name: 'Main navigation' })
  await navigation.getByRole('button', { name: 'Clients' }).click()
  await page.getByRole('button', { name: /Add Client/ }).click()
  await expect(page.getByRole('dialog', { name: 'Add Client' })).toBeVisible()
  await expectReadableText(page, 'Add client')
  await expect(page.getByRole('button', { name: 'Continue' })).toHaveCSS('background-color', 'rgb(225, 231, 225)')
  await page.getByLabel('Business name').fill('Fictional Example')
  await expectReadableText(page, 'Filled client form')
  const continueButton = page.getByRole('button', { name: 'Continue' })
  await expect(continueButton).toHaveCSS('background-color', 'rgb(33, 66, 30)')
  await expect(continueButton).toHaveCSS('color', 'rgb(255, 255, 255)')
  await page.keyboard.press('Tab')
  await continueButton.focus()
  await expect(continueButton).toHaveCSS('outline-style', 'solid')
  await expect(continueButton).toHaveCSS('outline-color', 'rgb(18, 100, 189)')
  await continueButton.hover()
  await expect(continueButton).toHaveCSS('background-color', 'rgb(49, 92, 45)')
  await expectReadableText(page, 'Hovered primary button')
  await page.mouse.down()
  await expect(continueButton).toHaveCSS('background-color', 'rgb(23, 53, 20)')
  await page.mouse.move(0, 0)
  await page.mouse.up()
  await continueButton.click()
  await expectReadableText(page, 'Accounting software')
  await continueButton.click()
  await expectReadableText(page, 'Financial connections')
  await page.getByRole('button', { name: 'Skip for now' }).click()
  await expectReadableText(page, 'Finish onboarding')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await navigation.getByRole('button', { name: 'Accounting Workspace' }).click()
  await page.locator('label.client-switcher select').selectOption({ label: 'ABC Plumbing' })
  await expect(page.getByRole('heading', { name: 'Chart of accounts' })).toBeVisible()
  await expectReadableText(page, 'Accounting workspace')
  await page.mouse.move(0, 0)
  await expectStyledButtons(page, 'Accounting workspace')
  await expect(page.getByRole('tab', { name: 'Accounts', exact: true })).toHaveCSS('box-shadow', /rgb\(242, 200, 117\)/)
  await page.getByRole('button', { name: 'New account' }).click()
  await expectReadableText(page, 'Accounting account form')
})
