import { expect, test } from '@playwright/test'
import { mockApp } from './support'
import { validateStatementImport, type StatementImportInput } from '../shared/statementImport'

test('isolates two fictional Sandbox connections in the client list', async ({ page }) => {
  const { unexpected } = await mockApp(page)
  const firmId = 'c0ffee00-0000-4000-8000-000000000001'
  const clients = ['A', 'B'].map((name, index) => ({
    id: `c0ffee00-0000-4000-8000-00000000000${index + 2}`, firmId,
    name: `Fictional Client ${name}`, contactName: '', email: '', phone: '', businessType: '', notes: '',
    accountingSoftware: 'quickbooks_online', archived: false, version: 1,
  }))
  const connected = new Map(clients.map((client) => [client.id, true]))
  const calls: string[] = []
  await page.route('**/api/local-ledger/clients', (route) => route.fulfill({ json: {
    accountType: 'bookkeeper', managementAvailable: true, clients,
  } }))
  await page.route('**/api/local-quickbooks/**', (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/availability')) return route.fulfill({ json: { enabled: true } })
    const parts = url.pathname.split('/')
    const companyId = parts.at(-2)!
    const action = parts.at(-1)!
    calls.push(`${companyId}:${action}`)
    if (action === 'status') return route.fulfill({ json: { connected: connected.get(companyId) } })
    if (action === 'records') return route.fulfill({ json: {
      items: [{ id: `${companyId}-account`, name: companyId === clients[0].id ? 'Fictional A Cash' : 'Fictional B Cash', date: '', documentNumber: '', amount: null, accountType: 'Bank' }],
      hasMore: false,
    } })
    if (action === 'disconnect') {
      expect(route.request().headers()['x-csrf-token']).toBeTruthy()
      connected.set(companyId, false)
      return route.fulfill({ status: 204 })
    }
    if (action === 'connect') {
      expect(route.request().headers()['x-csrf-token']).toBeTruthy()
      return route.fulfill({ json: { authorizationUrl: 'https://appcenter.intuit.com/connect/oauth2?state=fictional' } })
    }
    return route.fulfill({ status: 404 })
  })

  await page.route('https://appcenter.intuit.com/connect/oauth2**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<p>Mock Sandbox authorization</p>' }))
  await page.goto('./')
  await page.locator('nav.main-nav').getByRole('button', { name: /Clients/ }).click()
  const a = page.locator('.local-client-card').filter({ hasText: clients[0].name })
  const b = page.locator('.local-client-card').filter({ hasText: clients[1].name })
  await expect(a).toContainText('QuickBooks Sandbox: Connected')
  await expect(b).toContainText('QuickBooks Sandbox: Connected')
  await a.getByRole('button', { name: 'Load read-only records' }).click()
  await b.getByRole('button', { name: 'Load read-only records' }).click()
  await expect(a).toContainText('Fictional A Cash')
  await expect(a).not.toContainText('Fictional B Cash')
  await expect(b).toContainText('Fictional B Cash')
  await expect(b).not.toContainText('Fictional A Cash')
  await a.getByRole('button', { name: 'Disconnect Sandbox' }).click()
  await expect(a).toContainText('QuickBooks Sandbox: Not connected')
  await expect(b).toContainText('QuickBooks Sandbox: Connected')
  await a.getByRole('button', { name: 'Connect Sandbox' }).click()
  await expect(page.getByText('Mock Sandbox authorization')).toBeVisible()
  expect(calls).toContain(`${clients[0].id}:connect`)
  expect(unexpected).toEqual([])
})

  test('keeps local Sandbox pages client-scoped and does not fall back to demo data', async ({ page }) => {
    const { unexpected } = await mockApp(page)
    const firmId = 'c0ffee00-0000-4000-8000-000000000001'
    const clients = ['A', 'B'].map((name, index) => ({
      id: `c0ffee00-0000-4000-8000-00000000000${index + 2}`, firmId,
      name: `Fictional Client ${name}`, contactName: '', email: '', phone: '', businessType: '', notes: '',
      accountingSoftware: 'quickbooks_online', archived: false, version: 1,
    }))
    const reads: string[] = []
    let failB = false
    let delayA = false
    let completedA = false
    let releaseA: (() => void) | undefined
    const drafts = new Map<string, { statementDate: string; statement: string; checked: string[]; version: number }>()
    const periodEvents = new Map<string, { periodStart: string; periodEnd: string; statement: string; checked: string[]; version: number; actorId: string; recordedAt: string }[]>()
    const statementImports = new Map<string, unknown[]>()
    const statementPeriods = new Map<string, { id: string; periodStart: string; periodEnd: string }[]>()
    const statementMatches = new Map<string, unknown[]>()
    const reviewEvents = new Map<string, { version: number; action: 'signed' | 'reopened'; actorId: string; recordedAt: string; note: string; fingerprint: string;
      evidence: { fingerprint: string; period: string; sourceCounts: Record<string, number>; netIncomeCents: number; totalAssetsCents: number;
        checks: { report: string; label: string; detail: string }[] } }[]>()
    let evidenceFingerprint = 'a'.repeat(64)
    await page.route('**/api/local-ledger/clients', (route) => route.fulfill({ json: { accountType: 'bookkeeper', clients } }))
    await page.route('**/api/local-ledger/clients/*/initialize', (route) => route.fulfill({ json: { booksReady: true } }))
    await page.route('**/api/ledger/**', (route) => route.fulfill({ status: 503, json: { error: 'Mock ledger unavailable.' } }))
    await page.route('**/api/local-quickbooks/**', async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname.endsWith('/availability')) return route.fulfill({ json: { enabled: true } })
      const parts = url.pathname.split('/')
      const statementIndex = parts.indexOf('statement-imports')
      if (statementIndex !== -1) {
        const key = `${parts[statementIndex - 1]}:${parts[statementIndex + 1]}`
        const imports = statementImports.get(key) ?? []
        if (route.request().method() === 'GET') return route.fulfill({ json: { imports, matches: statementMatches.get(key) ?? [] } })
        expect(route.request().headers()['x-csrf-token']).toBeTruthy()
        if (parts[statementIndex + 2] === 'preview') return route.fulfill({ json: {
          overlaps: statementPeriods.get(key) ?? [], balancesVerified: true, accountCurrencyVerified: true,
        } })
        if (parts[statementIndex + 2] === 'match') {
          const value = route.request().postDataJSON() as { importId: string; lineId: string; version: number; action: 'confirmed' | 'removed'; entity?: string; transactionId?: string; reason: string }
          const prior = statementMatches.get(key) ?? []
          const version = value.version + 1
          statementMatches.set(key, [{ ...value, version, entity: value.entity ?? 'Purchase', transactionId: value.transactionId ?? `${parts[statementIndex - 1]}-record`,
            actorId: 'fictional-reviewer', recordedAt: '2026-11-01T00:00:00.000Z' }, ...prior])
          return route.fulfill({ json: { version } })
        }
        const body = route.request().postDataJSON() as { statement: StatementImportInput }
        const statement = validateStatementImport(body.statement)
        const id = `c0ffee00-0000-4000-8000-${String(100000000000 + imports.length)}`
        statementImports.set(key, [{ id, fileName: statement.fileName, periodStart: statement.periodStart, periodEnd: statement.periodEnd,
          currency: statement.currency, currencyVerified: true, openingCents: String(statement.opening), closingCents: String(statement.closing),
          contentId: 'fictional-content-identifier', confirmedOverlaps: [], lines: statement.lines, actorId: 'fictional-reviewer',
          recordedAt: '2026-11-01T00:00:00.000Z' }, ...imports])
        statementPeriods.set(key, [{ id, periodStart: statement.periodStart, periodEnd: statement.periodEnd }, ...(statementPeriods.get(key) ?? [])])
        return route.fulfill({ json: { id } })
      }
      if (parts.at(-2) === 'reconciliation-history') {
        const key = `${parts.at(-3)}:${parts.at(-1)}`
        const events = periodEvents.get(key) ?? []
        if (route.request().method() === 'GET') return route.fulfill({ json: { events } })
        expect(route.request().method()).toBe('POST')
        const value = route.request().postDataJSON() as { periodStart: string; periodEnd: string; statement: string; checked: string[]; version: number }
        const latest = events.find((event) => event.periodStart === value.periodStart && event.periodEnd === value.periodEnd)
        if ((latest?.version ?? 0) !== value.version) return route.fulfill({ status: 409, json: { error: 'Period conflict.' } })
        const version = value.version + 1
        periodEvents.set(key, [{ ...value, version, actorId: 'fictional-reviewer', recordedAt: '2026-11-01T00:00:00.000Z' }, ...events])
        return route.fulfill({ json: { version } })
      }
      const reviewIndex = parts.indexOf('statement-reviews')
      if (reviewIndex !== -1) {
        const key = `${parts[reviewIndex - 1]}:${parts[reviewIndex + 1]}`
        const events = reviewEvents.get(key) ?? []
        const action = parts[reviewIndex + 2]
        if (action === 'history') return route.fulfill({ json: { history: events } })
        if (!action) return route.fulfill({ json: {
          history: events, state: events[0]?.action !== 'signed' ? 'open' : events[0].fingerprint === evidenceFingerprint ? 'current' : 'stale',
          evidence: { fingerprint: evidenceFingerprint, period: parts[reviewIndex + 1], sourceCounts: { Purchase: 1 }, netIncomeCents: 10000, totalAssetsCents: 20000, checks: [] },
        } })
        const body = route.request().postDataJSON() as { version: number; note?: string; reason?: string; fingerprint?: string }
        if ((events[0]?.version ?? 0) !== body.version) return route.fulfill({ status: 409, json: { error: 'Review conflict.' } })
        const version = body.version + 1
        const fingerprint = body.fingerprint ?? events[0]?.fingerprint ?? ''
        const event = { version, action: action === 'sign' ? 'signed' as const : 'reopened' as const,
          actorId: 'fictional-reviewer', recordedAt: '2026-11-01T00:00:00.000Z',
          note: body.note ?? body.reason ?? '', fingerprint,
          evidence: { fingerprint, period: parts[reviewIndex + 1], sourceCounts: { Purchase: 1 }, netIncomeCents: 10000, totalAssetsCents: 20000, checks: [] } }
        reviewEvents.set(key, [event, ...events])
        return route.fulfill({ json: { version } })
      }
      if (parts.at(-2) === 'review-drafts') {
        const key = `${parts.at(-3)}:${parts.at(-1)}`
        if (route.request().method() === 'GET') return route.fulfill({ json: drafts.get(key) ?? { statementDate: '', statement: '', checked: [], version: 0 } })
        expect(route.request().method()).toBe('PUT')
        const value = route.request().postDataJSON() as { statementDate: string; statement: string; checked: string[]; version: number }
        if ((drafts.get(key)?.version ?? 0) !== value.version) return route.fulfill({ status: 409, json: { error: 'Draft conflict.' } })
        drafts.set(key, { ...value, version: value.version + 1 })
        return route.fulfill({ json: { version: value.version + 1 } })
      }
      const id = parts.at(-2)!
      const action = parts.at(-1)!
      if (action === 'status') return route.fulfill({ json: { connected: true } })
      expect(route.request().method()).toBe('GET')
      reads.push(`${id}:${action}`)
      const delayed = id === clients[0].id && action === 'records' && delayA
      if (delayed) {
        delayA = false
        await new Promise<void>((resolve) => { releaseA = resolve })
      }
      if (id === clients[1].id && failB) return route.fulfill({ status: 503, json: { error: 'Fictional B unavailable.' } })
      const label = id === clients[0].id ? 'Fictional A' : 'Fictional B'
      if (action === 'count') return route.fulfill({ json: { count: 1 } })
      if (action === 'records') {
        const entity = url.searchParams.get('entity')
        const purchase = entity === 'Purchase'
        const account = entity === 'Account'
        const item = {
          id: `${id}-record`, name: `${label} ${entity}`, date: '2026-10-01', documentNumber: '', amount: 100,
          accountType: account ? 'Bank' : '', counterparty: `${label} contact`, dueDate: '2026-10-05', balance: 40,
          description: `${label} transaction details`, currency: 'USD', currentBalance: account ? 1000 : null, active: account ? true : null,
          accountIds: purchase ? [`${id}-record`] : [], categoryStatus: purchase ? 'missing' : 'unavailable',
          lines: purchase ? [{ description: 'Office supplies', amount: 100, category: 'Uncategorized Expense', categoryStatus: 'missing' }] : [],
        }
        try {
          await route.fulfill({ json: {
            items: [item],
            hasMore: false,
          } })
        } catch (error) { if (!delayed) throw error }
        if (delayed) completedA = true
        return
      }
      if (action === 'report') return route.fulfill({ json: {
        Header: { ReportName: 'ProfitAndLoss', StartPeriod: url.searchParams.get('start'), EndPeriod: url.searchParams.get('end'), Currency: 'USD' },
        Columns: { Column: [{ ColType: 'Account' }, { ColType: 'Money', ColTitle: 'Total' }] },
        Rows: { Row: [{ ColData: [{ value: `${label} report` }, { value: '10.00' }] }] },
      } })
      return route.fulfill({ status: 404 })
    })
    await page.goto('./')
    const nav = page.locator('nav.main-nav')
    await nav.getByRole('button', { name: 'Clients' }).click()
    await page.locator('.local-client-card').filter({ hasText: clients[0].name }).getByRole('button', { name: 'Open Books' }).click()
    await expect(page.getByLabel('Local client')).toHaveValue(clients[0].id)
    const views = ['Dashboard', 'Transactions', 'Reconcile', 'Receivables', 'Payables', 'Reports', 'Bookkeeping Review', 'Month End']
    for (const view of views) {
      await nav.getByRole('button', { name: new RegExp(view) }).click()
      await expect(page.locator('.page-content')).toContainText('Fictional Client A')
      await expect(page.locator('.page-content')).not.toContainText('Fictional B')
      if (view === 'Reports') await expect(page.locator('.page-content')).toContainText('Fictional A report')
      else if (view === 'Month End') await expect(page.locator('.page-content')).toContainText('checks verified complete')
      else await expect(page.locator('.page-content')).toContainText(/Fictional A (Account|Purchase|Invoice|Bill)/)
      if (view === 'Dashboard') {
        await expect(page.locator('.page-content')).toContainText('USD 40.00')
        await expect(page.locator('.page-content')).toContainText('1 overdue')
        expect(await page.locator('.metric-card').first().evaluate((element) => {
          const probe = document.createElement('span')
          probe.style.color = 'var(--green)'
          element.append(probe)
          const matches = getComputedStyle(element).borderTopColor === getComputedStyle(probe).color
          probe.remove()
          return matches
        })).toBe(true)
      }
      if (view === 'Bookkeeping Review') await expect(page.locator('.page-content')).toContainText('Possible missing or uncategorized account')
      if (view === 'Month End') await expect(page.locator('.page-content')).toContainText('Purchase expense-line categories for this month: Needs review')
      if (view === 'Reports') await expect(page.locator('.page-content')).toContainText('USD 10.00')
    }
    await page.getByLabel('Local client').selectOption(clients[1].id)
    await expect(page.locator('.page-content')).toContainText('checks verified complete')
    await expect(page.locator('.page-content')).not.toContainText('Fictional A Account')
    for (const view of views) {
      await nav.getByRole('button', { name: new RegExp(view) }).click()
      if (view === 'Reports') await expect(page.locator('.page-content')).toContainText('Fictional B report')
      else if (view === 'Month End') await expect(page.locator('.page-content')).toContainText('checks verified complete')
      else await expect(page.locator('.page-content')).toContainText(/Fictional B (Account|Purchase|Invoice|Bill)/)
      await expect(page.locator('.page-content')).not.toContainText('Fictional A')
    }
    await nav.getByRole('button', { name: /Transactions/ }).click()
    await page.getByLabel('Search loaded records').fill('Fictional B')
    await page.getByLabel('Category status').selectOption('missing')
    await page.getByRole('button', { name: 'Details', exact: true }).click()
    await expect(page.locator('.page-content')).toContainText('Office supplies')
    await expect(page.locator('.page-content')).toContainText('Uncategorized Expense')
    await nav.getByRole('button', { name: /Receivables/ }).click()
    await expect(page.locator('.page-content')).toContainText('Partly settled; overdue')
    await expect(page.locator('.page-content')).toContainText('USD 40.00')
    await nav.getByRole('button', { name: /Reconcile/ }).click()
    await page.getByLabel('Bank or card account').selectOption(`${clients[1].id}-record`)
    await page.getByLabel('Review workspace').selectOption('legacy')
    await page.getByLabel('Statement date').fill('2026-10-15')
    await page.getByLabel('Statement balance USD').fill('900')
    await expect(page.locator('.page-content')).toContainText('USD 100.00')
    await page.getByRole('checkbox', { name: /Fictional B Purchase/ }).check()
    await page.getByRole('button', { name: 'Save review draft' }).click()
    await expect.poll(() => drafts.size).toBe(1)
    await nav.getByRole('button', { name: /Dashboard/ }).click()
    await nav.getByRole('button', { name: /Reconcile/ }).click()
    await page.getByLabel('Bank or card account').selectOption(`${clients[1].id}-record`)
    await page.getByLabel('Review workspace').selectOption('legacy')
    await expect(page.getByLabel('Statement date')).toHaveValue('2026-10-15')
    await expect(page.getByRole('checkbox', { name: /Fictional B Purchase/ })).toBeChecked()
    await page.getByLabel('Local client').selectOption(clients[0].id)
    await page.getByLabel('Bank or card account').selectOption(`${clients[0].id}-record`)
    await page.getByLabel('Review workspace').selectOption('legacy')
    await expect(page.getByLabel('Statement date')).toHaveValue('')
    await expect(page.getByRole('checkbox', { name: /Fictional A Purchase/ })).not.toBeChecked()
    await page.getByLabel('Local client').selectOption(clients[1].id)
    await page.getByLabel('Bank or card account').selectOption(`${clients[1].id}-record`)
    await page.getByLabel('Statement period start').fill('2026-10-01')
    await page.getByLabel('Statement period end').fill('2026-10-31')
    await page.getByRole('button', { name: 'Open statement period' }).click()
    await page.getByLabel('Period statement balance USD').fill('500')
    await page.getByRole('checkbox', { name: /Fictional B Purchase/ }).check()
    await page.getByRole('button', { name: 'Save period review' }).click()
    await expect.poll(() => periodEvents.size).toBe(1)
    await page.getByLabel('Review workspace').selectOption('statements')
    await page.getByLabel('Statement period start').fill('2026-10-01')
    await page.getByLabel('Statement period end').fill('2026-10-31')
    await page.getByLabel('Opening balance (optional)').fill('0')
    await page.getByLabel('Closing balance (optional)').fill('100')
    await page.getByLabel('Statement CSV').setInputFiles({
      name: 'fictional-bank.csv', mimeType: 'text/csv',
      buffer: Buffer.from('Date,Description,Amount\n2026-10-01,Fictional purchase,100.00'),
    })
    await expect(page.getByText('Preview: 1 lines.', { exact: false })).toBeVisible()
    await page.getByRole('button', { name: 'Check and import statement' }).click()
    await expect(page.getByText('Statement imported for review.', { exact: false })).toBeVisible()
    await page.getByRole('button', { name: 'Review statement' }).click()
    await page.getByRole('button', { name: 'Find QuickBooks candidates' }).click()
    await expect(page.getByText('1 candidate(s); manual review required', { exact: false })).toBeVisible()
    page.once('dialog', (dialog) => void dialog.accept())
    await page.getByRole('button', { name: 'Confirm candidate' }).click()
    await expect(page.getByText('Manual match recorded: Purchase', { exact: false })).toBeVisible()
    page.once('dialog', (dialog) => void dialog.accept('Fictional correction'))
    await page.getByRole('button', { name: 'Remove match' }).click()
    await page.getByText('Match audit history').click()
    await expect(page.getByText('Fictional correction', { exact: false })).toBeVisible()
    failB = true
    await page.getByRole('button', { name: 'Find QuickBooks candidates' }).click()
    await expect(page.getByRole('alert')).toContainText('Fictional B unavailable')
    await expect(page.getByText('Unmatched; matching not run', { exact: false })).toBeVisible()
    failB = false
    await page.getByLabel('Statement CSV').setInputFiles({
      name: 'fictional-overlap.csv', mimeType: 'text/csv',
      buffer: Buffer.from('Date,Description,Amount\n2026-10-01,Second fictional purchase,100.00'),
    })
    const bKey = `${clients[1].id}:${clients[1].id}-record`
    page.once('dialog', (dialog) => void dialog.dismiss())
    await page.getByRole('button', { name: 'Check and import statement' }).click()
    expect(statementImports.get(bKey)).toHaveLength(1)
    page.once('dialog', (dialog) => void dialog.accept())
    await page.getByRole('button', { name: 'Check and import statement' }).click()
    await expect.poll(() => statementImports.get(bKey)?.length).toBe(2)
    await page.getByLabel('Local client').selectOption(clients[0].id)
    await page.getByLabel('Bank or card account').selectOption(`${clients[0].id}-record`)
    await page.getByLabel('Review workspace').selectOption('statements')
    await expect(page.getByText('No statements imported for this account.')).toBeVisible()
    await expect(page.locator('.page-content')).not.toContainText('fictional-bank.csv')
    await page.getByLabel('Local client').selectOption(clients[1].id)
    await page.getByLabel('Bank or card account').selectOption(`${clients[1].id}-record`)
    await page.getByLabel('Statement period start').fill('2026-10-01')
    await page.getByLabel('Statement period end').fill('2026-10-31')
    await page.getByRole('button', { name: 'Open statement period' }).click()
    await expect(page.getByText('fictional-bank.csv', { exact: false })).toBeVisible()
    await page.getByText('fictional-bank.csv', { exact: false }).click()
    await expect(page.getByText('2026-10-01 · Fictional purchase', { exact: false })).toContainText('Unmatched; review required')
    await nav.getByRole('button', { name: /Month End/ }).click()
    await page.getByLabel('Month').fill('2026-10')
    await page.getByRole('button', { name: 'Verify review evidence' }).click()
    await page.getByLabel('Review note').fill('Verified statements')
    await page.getByRole('button', { name: 'Sign financial statement review' }).click()
    await expect(page.locator('.page-content')).toContainText('Signed by reviewer fictional-reviewer')
    evidenceFingerprint = 'b'.repeat(64)
    await page.getByRole('button', { name: 'Verify review evidence' }).click()
    await expect(page.locator('.page-content')).toContainText('Stale; source records changed')
    await page.getByLabel('Reason for reopening').fill('Source changed')
    await page.getByRole('button', { name: 'Reopen statement review' }).click()
    await expect(page.locator('.page-content')).toContainText('Reopened by reviewer fictional-reviewer')
    await page.getByLabel('Local client').selectOption(clients[0].id)
    await page.getByLabel('Month').fill('2026-10')
    await expect(page.locator('.page-content')).toContainText('No statement reviews recorded.')
    await page.getByLabel('Local client').selectOption(clients[1].id)
    await nav.getByRole('button', { name: /Transactions/ }).click()
    delayA = true
    await page.getByLabel('Local client').selectOption(clients[0].id)
    await expect.poll(() => Boolean(releaseA)).toBe(true)
    await expect(page.getByLabel('Local client')).toHaveValue(clients[0].id)
    await page.getByLabel('Local client').selectOption(clients[1].id)
    await expect(page.locator('.page-content')).toContainText('Fictional B Purchase')
    releaseA!()
    await expect.poll(() => completedA).toBe(true)
    await expect(page.locator('.page-content')).not.toContainText('Fictional A Purchase')
    failB = true
    await nav.getByRole('button', { name: /Receivables/ }).click()
    await expect(page.locator('.page-content').getByRole('alert')).toContainText('Fictional B unavailable')
    await expect(page.locator('.page-content')).not.toContainText('Fictional A')
    await expect(page.locator('.page-content')).not.toContainText('ABC')
    expect(reads).toContain(`${clients[0].id}:report`)
    expect(reads).toContain(`${clients[1].id}:report`)
    expect(unexpected).toEqual([])
  })
