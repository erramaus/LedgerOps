import { expect, test, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const enabled = process.env.LEDGEROPS_CONNECTED_E2E === 'true'
const clientsEnabled = process.env.LEDGEROPS_CONNECTED_E2E_CLIENTS === 'true'
const phase = process.env.LEDGEROPS_CONNECTED_E2E_PHASE
const password = process.env.LEDGEROPS_LOCAL_USER_PASSWORD
const markerFile = process.env.LEDGEROPS_CONNECTED_E2E_MARKER
const manualLogin = process.env.LEDGEROPS_CONNECTED_E2E_MANUAL_LOGIN === 'true'

function configuration() {
  if (!enabled || process.env.CI || !process.env.LOCALAPPDATA || !password || !markerFile) {
    throw new Error('Local connected E2E configuration is incomplete.')
  }
  return JSON.parse(readFileSync(path.join(process.env.LOCALAPPDATA, 'LedgerOps', 'accounting-dev', 'settings.json'), 'utf8')) as {
    companyId: string; adminPassword: string
  }
}

async function login(page: Page, user: string, userPassword?: string) {
  await page.goto('./')
  await page.getByRole('button', { name: /Sign in securely/ }).click()
  if (manualLogin) {
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible({ timeout: 240_000 })
    return
  }
  if (!userPassword) throw new Error('Local connected E2E credentials are not configured.')
  await page.locator('#username').fill(user)
  try { await page.locator('#password').fill(userPassword) }
  catch { throw new Error('Unable to enter the local development credential.') }
  await page.locator('#kc-login').click()
}

async function connected(page: Page) {
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Accounting Workspace' }).click()
  await page.getByLabel('Workspace data provider').selectOption('connected')
  await expect(page.getByText('Connected local PostgreSQL.', { exact: false })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'Fictional Cash', exact: true })).toBeVisible()
}

test('real OIDC and PostgreSQL draft lifecycle', async ({ page, request }) => {
  test.skip(!enabled, 'Requires the isolated local accounting environment.')
  const config = configuration()
  const base = `http://localhost:5173/api/ledger/${config.companyId}`
  expect((await request.get(`${base}/accounts`)).status()).toBe(401)
  await login(page, 'ledgerops.dev', password!)
  await connected(page)
  const signedIn = await (await page.request.get('http://localhost:5173/api/auth/session')).json()
  expect(typeof signedIn.user.name).toBe('string')
  await page.getByLabel('Workspace data provider').selectOption('fictional')
  await page.locator('label.client-switcher select').selectOption({ label: 'ABC Plumbing' })
  await expect(page.getByRole('cell', { name: 'Cash', exact: true })).toBeVisible()
  await page.getByLabel('Workspace data provider').selectOption('connected')
  await expect(page.getByRole('cell', { name: 'Fictional Cash', exact: true })).toBeVisible()
  expect((await page.request.get(`http://localhost:5173/api/ledger/${randomUUID()}/accounts`)).status()).toBe(403)
  expect((await page.request.post(`${base}/journal-drafts`, {
    headers: { Origin: 'http://localhost:5173', 'X-CSRF-Token': 'invalid' }, data: {},
  })).status()).toBe(403)
  await page.getByRole('tab', { name: 'Journal Drafts' }).click()
  if (phase === 'before') {
    const memo = `Connected verification ${randomUUID()}`
    const reference = `JE-${memo.slice(-12)}`
    await page.getByRole('tab', { name: 'Accounts', exact: true }).click()
    await page.getByRole('button', { name: 'New account' }).click()
    await page.getByLabel('Account number').fill(`T${memo.slice(-12)}`)
    await page.getByLabel('Account name').fill(`Account ${memo}`)
    await page.getByLabel('Account description').fill('Fictional connected account')
    await page.locator('form').getByLabel('Account type').selectOption('expense')
    await page.getByRole('button', { name: 'Save account' }).click()
    const account = page.getByRole('row').filter({ has: page.getByRole('cell', { name: `Account ${memo}`, exact: true }) })
    await account.getByRole('button', { name: `Edit Account ${memo}` }).click()
    await page.getByLabel('Account name').fill(`Account ${memo} edited`)
    await page.getByRole('button', { name: 'Save account' }).click()
    await page.reload()
    await connected(page)
    await expect(page.getByRole('cell', { name: `Account ${memo} edited`, exact: true })).toBeVisible()
    await page.getByRole('tab', { name: 'Journal Drafts' }).click()
    await page.getByRole('button', { name: 'New journal draft' }).click()
    await page.getByLabel('Journal reference (optional)').fill(reference)
    await page.getByLabel('Description', { exact: true }).fill(memo)
    const debit = page.getByRole('group', { name: 'Line 1' })
    const credit = page.getByRole('group', { name: 'Line 2' })
    await debit.getByLabel('Account').selectOption({ label: '1000 · Fictional Cash' })
    await credit.getByLabel('Account').selectOption({ label: '6000 · Fictional Expense' })
    await debit.getByLabel('Debit').fill('12.34')
    await credit.getByLabel('Credit').fill('12.33')
    await page.getByRole('button', { name: 'Save draft' }).click()
    await expect(page.getByRole('alert')).toContainText('Total debits must equal total credits')
    await expect(page.getByText('Difference: $0.01 (debits exceed credits)')).toBeVisible()
    await debit.getByLabel('Debit').fill('12.24')
    await credit.getByLabel('Credit').fill('12.34')
    await page.getByRole('button', { name: 'Add line' }).click()
    const third = page.getByRole('group', { name: 'Line 3' })
    await third.getByLabel('Account').selectOption({ label: '6000 · Fictional Expense' })
    await third.getByLabel('Debit').fill('0.10')
    await third.getByLabel('Line description').fill('Fictional connected line')
    await expect(page.getByText('Difference: $0.00')).toBeVisible()
    await expect(page.getByText('Debits and credits balance.')).toBeVisible()
    await page.getByRole('button', { name: 'Save draft' }).click()
    await expect(page.getByText(memo, { exact: true })).toBeVisible()
    const entry = page.locator('article.accounting-entry').filter({ hasText: memo })
    await entry.getByRole('button', { name: 'Edit draft' }).click()
    const originalDate = await page.getByLabel('Date', { exact: true }).inputValue()
    if (!originalDate) throw new Error('The fictional journal needs an open current period.')
    const changedDate = `${originalDate.slice(0, 8)}${originalDate.endsWith('01') ? '02' : '01'}`
    await page.getByLabel('Date', { exact: true }).fill(changedDate)
    writeFileSync(markerFile!, JSON.stringify({ memo, reference, changedDate }), { flag: 'wx' })
    await page.getByLabel('Description', { exact: true }).fill(`${memo} edited`)
    await page.getByRole('button', { name: 'Save draft' }).click()
    await expect(page.getByText(`${memo} edited`, { exact: true })).toBeVisible()
    await page.reload()
    await connected(page)
    await page.getByRole('tab', { name: 'Journal Drafts' }).click()
    await expect(page.getByText(`${memo} edited`, { exact: true })).toBeVisible()
    await page.getByRole('tab', { name: 'Journal History' }).click()
    await page.getByLabel('Search journal history').fill(memo)
    await expect(page.getByText(`${memo} edited`, { exact: true })).toBeVisible()
    await expect(page.locator('article.accounting-entry').filter({ hasText: `${memo} edited` })
      .getByText(/Fictional connected line/)).toBeVisible()
    await page.getByLabel('Search journal audit history').fill(memo)
    const editedAudit = page.getByRole('region', { name: 'Journal audit history' }).getByRole('listitem').filter({ hasText: 'Draft edited' })
    await expect(editedAudit).toContainText(signedIn.user.name)
    await page.reload()
    await connected(page)
    await page.getByRole('tab', { name: 'Journal History' }).click()
    await page.getByLabel('Search journal audit history').fill(memo)
    await expect(page.getByRole('region', { name: 'Journal audit history' }).getByText(/Draft edited/)).toBeVisible()
  } else if (phase === 'after') {
    const { memo: original, reference, changedDate } = JSON.parse(readFileSync(markerFile!, 'utf8')) as { memo: string; reference: string; changedDate: string }
    const memo = `${original} edited`
    await page.getByRole('tab', { name: 'Accounts', exact: true }).click()
    const account = page.getByRole('row').filter({ has: page.getByRole('cell', { name: `Account ${memo}`, exact: true }) })
    await expect(account).toContainText('Fictional connected account')
    await account.getByRole('button', { name: `Archive Account ${memo}` }).click()
    await page.getByRole('button', { name: 'Confirm archive' }).click()
    await expect(account).toContainText('Archived')
    await expect(page.locator('li').filter({ hasText: 'account.archive' }).filter({ hasText: `Account ${memo}` })).toBeVisible()
    await page.getByRole('tab', { name: 'Journal Drafts' }).click()
    const entry = page.locator('article.accounting-entry').filter({ hasText: memo })
    await expect(entry).toBeVisible()
    await expect(entry).toContainText(`${reference} · ${changedDate}`)
    await entry.getByRole('button', { name: 'Validate draft' }).click()
    await expect(page.getByText(/passed server validation/)).toBeVisible()
    await entry.getByRole('button', { name: 'Delete draft' }).click()
    await page.getByLabel('Reason for deletion').fill('Automated fictional verification')
    await page.getByRole('button', { name: 'Confirm delete' }).click()
    await expect(entry).toHaveCount(0)
    await page.getByRole('tab', { name: 'Journal History' }).click()
    await page.getByLabel('Search journal audit history').fill(original)
    const audit = page.getByRole('region', { name: 'Journal audit history' })
    const editedAudit = audit.getByRole('listitem').filter({ hasText: 'Draft edited' })
    const validationAudit = audit.getByRole('listitem').filter({ hasText: 'Draft validated' })
    const deletedAudit = audit.getByRole('listitem').filter({ hasText: 'Draft deleted' })
    await expect(editedAudit).toContainText(signedIn.user.name)
    await expect(validationAudit).toContainText(signedIn.user.name)
    await expect(deletedAudit).toContainText('Automated fictional verification')
    await expect(deletedAudit).toContainText(signedIn.user.name)
  } else throw new Error('A local E2E phase is required.')
})

test('a different real OIDC user is denied', async ({ browser, request }) => {
  test.skip(!enabled, 'Requires the isolated local accounting environment.')
  test.skip(phase !== 'before', 'The unauthorized-user check runs in the first phase.')
  const config = configuration()
  const id = randomUUID()
  const username = `denied-${id}`
  const userPassword = `${randomUUID()}${randomUUID()}`
  const admin = await request.post('http://localhost:18080/realms/master/protocol/openid-connect/token', {
    form: { grant_type: 'password', client_id: 'admin-cli', username: 'ledgerops-local-admin', password: config.adminPassword },
  })
  expect(admin.status()).toBe(200)
  const token: unknown = (await admin.json()).access_token
  if (typeof token !== 'string') throw new Error('Invalid local identity administrator response.')
  const headers = { Authorization: `Bearer ${token}` }
  const created = await request.post('http://localhost:18080/admin/realms/ledgerops-local/users', {
    headers, data: { id, username, email: `${id}@example.invalid`, emailVerified: true, enabled: true,
      firstName: 'Fictional', lastName: 'Denied', credentials: [{ type: 'password', value: userPassword, temporary: false }] },
  })
  expect(created.status()).toBe(201)
  const location = created.headers().location
  const createdId = location && new URL(location).pathname.split('/').at(-1)
  if (!createdId || !/^[0-9a-f-]{36}$/i.test(createdId)) throw new Error('Local identity provider returned an invalid user ID.')
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    await login(page, username, userPassword)
    await expect(page.getByRole('button', { name: /Sign in securely/ })).toBeVisible()
    const session = await page.request.get('http://localhost:5173/api/auth/session')
    expect(await session.json()).toMatchObject({ authenticated: false })
    expect((await page.request.get(`http://localhost:5173/api/ledger/${config.companyId}/accounts`)).status()).toBe(401)
  } finally {
    await context.close()
    const removed = await request.delete(`http://localhost:18080/admin/realms/ledgerops-local/users/${createdId}`, { headers })
    if (removed.status() !== 204) throw new Error(`Unable to remove the fictional unauthorized test user (HTTP ${removed.status()}).`)
  }
})

test('local client onboarding keeps two fictional company books separate across refresh', async ({ page }) => {
  test.skip(!enabled || !clientsEnabled, 'Requires a fresh local Bookkeeper workspace with local client management enabled.')
  test.setTimeout(manualLogin ? 300_000 : 60_000)
  const suffix = process.env.LEDGEROPS_CONNECTED_E2E_CLIENT_SUFFIX ?? randomUUID().slice(0, 8)
  if (!/^[a-zA-Z0-9]{1,16}$/.test(suffix)) throw new Error('Invalid fictional client test suffix.')
  const firstName = `Fictional Onboarding A ${suffix}`
  const secondName = `Fictional Onboarding B ${suffix}`
  const firstAccount = `Onboarding Account ${suffix}`
  const secondAccount = `Second Onboarding Account ${suffix}`

  await login(page, 'ledgerops.dev', password)
  if (phase === 'after') {
    if (!process.env.LEDGEROPS_CONNECTED_E2E_CLIENT_SUFFIX) throw new Error('A fixed fictional client suffix is required after restart.')
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Accounting Workspace' }).click()
    await page.getByLabel('Workspace data provider').selectOption('connected')
    await page.getByLabel('Connected client').selectOption({ label: firstName })
    await expect(page.getByRole('cell', { name: firstAccount, exact: true })).toBeVisible()
    await expect(page.getByRole('cell', { name: secondAccount, exact: true })).toHaveCount(0)
    await page.getByLabel('Connected client').selectOption({ label: secondName })
    await expect(page.getByRole('cell', { name: secondAccount, exact: true })).toBeVisible()
    await expect(page.getByRole('cell', { name: firstAccount, exact: true })).toHaveCount(0)
    return
  }
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Clients' }).click()
  await page.getByRole('button', { name: /Add Client/ }).click()
  await page.getByLabel('Business name *').fill(firstName)
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByLabel('None', { exact: true }).check()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Skip for now' }).click()
  await page.getByRole('button', { name: 'Save Client & Open Books' }).click()

  await page.getByLabel('Workspace data provider').selectOption('connected')
  await expect(page.getByLabel('Connected client')).toBeVisible()
  await page.getByLabel('Connected client').selectOption({ label: firstName })
  await expect(page.getByText(`Company: ${firstName}`)).toBeVisible()
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click()
  await page.getByRole('button', { name: 'New account' }).click()
  await page.getByLabel('Account number').fill(`ONB${suffix}`)
  await page.getByLabel('Account name').fill(firstAccount)
  await page.getByLabel('Account description').fill('Fictional isolated onboarding test')
  await page.locator('form').getByLabel('Account type').selectOption('expense')
  await page.getByRole('button', { name: 'Save account' }).click()
  await expect(page.getByRole('cell', { name: firstAccount, exact: true })).toBeVisible()

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Clients' }).click()
  await page.getByLabel('Search clients').fill(firstName)
  const firstClient = page.getByRole('article').filter({ hasText: firstName })
  await expect(firstClient).toBeVisible()
  await firstClient.getByRole('button', { name: 'Edit' }).click()
  await page.getByLabel('Contact name').fill('Fictional Contact')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(firstClient).toContainText('Fictional Contact')
  await page.getByLabel('Search clients').clear()
  await page.getByRole('button', { name: /Add Client/ }).click()
  await page.getByLabel('Business name *').fill(secondName)
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Skip for now' }).click()
  await page.getByRole('button', { name: 'Save Client & Open Books' }).click()
  await page.getByLabel('Workspace data provider').selectOption('connected')
  await page.getByLabel('Connected client').selectOption({ label: secondName })
  await expect(page.getByText(`Company: ${secondName}`)).toBeVisible()
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click()
  await expect(page.getByRole('cell', { name: firstAccount, exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'New account' }).click()
  await page.getByLabel('Account number').fill(`ONB2${suffix}`)
  await page.getByLabel('Account name').fill(secondAccount)
  await page.getByLabel('Account description').fill('Second fictional isolated onboarding test')
  await page.locator('form').getByLabel('Account type').selectOption('expense')
  await page.getByRole('button', { name: 'Save account' }).click()
  await expect(page.getByRole('cell', { name: secondAccount, exact: true })).toBeVisible()

  await page.reload()
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Accounting Workspace' }).click()
  await page.getByLabel('Workspace data provider').selectOption('connected')
  await page.getByLabel('Connected client').selectOption({ label: firstName })
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click()
  await expect(page.getByRole('cell', { name: firstAccount, exact: true })).toBeVisible()
  await expect(page.getByRole('cell', { name: secondAccount, exact: true })).toHaveCount(0)
  if (phase === 'before') return

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Clients' }).click()
  await page.getByLabel('Search clients').fill(secondName)
  await page.getByRole('article').filter({ hasText: secondName }).getByRole('button', { name: 'Archive' }).click()
  await page.getByRole('button', { name: 'Confirm archive' }).click()
  await page.getByLabel('Show archived').check()
  await expect(page.getByText('Archived', { exact: true })).toBeVisible()
})
