import { expect, test } from '@playwright/test'

test('test API mode sends session CSRF and reloads a saved draft', async ({ page }) => {
  const firmId = 'c0ffee00-0000-4000-8000-000000000001'
  const companyId = 'c0ffee00-0000-4000-8000-000000000002'
  const cashId = 'c0ffee00-0000-4000-8000-000000000003'
  const expenseId = 'c0ffee00-0000-4000-8000-000000000004'
  const entryId = 'c0ffee00-0000-4000-8000-000000000005'
  const scope = { firmId, companyId }
  const accounts = [
    { ...scope, id: cashId, code: '1000', name: 'Cash', accountClass: 'asset', status: 'active', version: 1 },
    { ...scope, id: expenseId, code: '6000', name: 'Expense', accountClass: 'expense', status: 'active', version: 1 },
  ]
  const periods = [{ ...scope, key: '2025-01', startDate: '2025-01-01', endDate: '2025-01-31', status: 'open', version: 1 }]
  let entries: object[] = []
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: { configured: true, authenticated: true, user: { sub: 'fictional-owner', email: 'fictional@example.invalid' }, csrfToken: 'fictional-token' } }))
  await page.route('**/api/ledger/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/accounts')) return route.fulfill({ json: { accounts } })
    if (url.pathname.endsWith('/periods')) return route.fulfill({ json: { periods } })
    if (url.pathname.endsWith('/journal-history')) return route.fulfill({ json: { history: { entries, nextCursor: null } } })
    if (url.pathname.endsWith('/validation')) return route.fulfill({ json: { valid: true, version: 1 } })
    if (route.request().method() === 'POST' && url.pathname.endsWith('/journal-drafts')) {
      expect(route.request().headers()['x-csrf-token']).toBe('fictional-token')
      const input = route.request().postDataJSON()
      entries = [{ ...scope, id: entryId, periodKey: '2025-01', date: input.date, memo: input.memo, status: 'draft', version: 1,
        createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z',
        lines: input.lines.map((line: object, index: number) => ({ ...line, ...scope, entryId, id: index === 0 ? cashId : expenseId })) }]
      return route.fulfill({ status: 201, json: { entry: entries[0] } })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected test request' } })
  })

  await page.goto(`./e2e/fixtures/accountingWorkspace.html?mode=api&company=${companyId}`)
  await page.getByRole('tab', { name: 'Journal Drafts' }).click()
  await page.getByRole('button', { name: 'New journal draft' }).click()
  await page.getByLabel('Date', { exact: true }).fill('2025-01-15')
  await page.getByLabel('Description', { exact: true }).fill('Persisted test draft')
  const first = page.getByRole('group', { name: 'Line 1' })
  const second = page.getByRole('group', { name: 'Line 2' })
  await first.getByLabel('Account').selectOption(cashId)
  await second.getByLabel('Account').selectOption(expenseId)
  await first.getByLabel('Debit').fill('5')
  await second.getByLabel('Credit').fill('5')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(page.getByText('Draft saved. No journal was posted.')).toBeVisible()
  await page.reload()
  await page.getByRole('tab', { name: 'Journal Drafts' }).click()
  await expect(page.getByText('Persisted test draft')).toBeVisible()
  await page.getByRole('button', { name: 'Validate draft' }).click()
  await expect(page.getByText('Draft version 1 passed server validation. No journal was posted.')).toBeVisible()
})

test('test API mode rejects development bypass sessions', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: {
    configured: true, authenticated: true, devBypass: true,
    user: { sub: 'dev-bypass', email: 'dev-bypass@localhost' }, csrfToken: 'fictional-token',
  } }))
  let ledgerRequests = 0
  await page.route('**/api/ledger/**', (route) => { ledgerRequests++; return route.abort() })
  await page.goto('./e2e/fixtures/accountingWorkspace.html?mode=api&company=c0ffee00-0000-4000-8000-000000000002')
  await expect(page.getByRole('alert')).toContainText('real authenticated session')
  expect(ledgerRequests).toBe(0)
})

test('searches and paginates history through the test API', async ({ page }) => {
  const firmId = 'c0ffee00-0000-4000-8000-000000000001'
  const companyId = 'c0ffee00-0000-4000-8000-000000000002'
  const firstId = 'c0ffee00-0000-4000-8000-000000000003'
  const secondId = 'c0ffee00-0000-4000-8000-000000000004'
  const entry = (id: string, memo: string) => ({
    firmId, companyId, id, periodKey: '2025-01', date: '2025-01-15', memo, status: 'draft', version: 1, lines: [],
    createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z',
  })
  const historyRequests: string[] = []
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: {
    configured: true, authenticated: true, user: { sub: 'fictional-owner', email: 'fictional@example.invalid' }, csrfToken: 'fictional-token',
  } }))
  await page.route('**/api/ledger/**', (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/accounts')) return route.fulfill({ json: { accounts: [] } })
    if (url.pathname.endsWith('/periods')) return route.fulfill({ json: { periods: [] } })
    if (url.pathname.endsWith('/journal-audit')) return route.fulfill({ json: { events: [], nextCursor: null } })
    historyRequests.push(url.search)
    if (!url.searchParams.has('search')) return route.fulfill({ json: { history: { entries: [], nextCursor: null } } })
    const second = url.searchParams.has('beforeId')
    return route.fulfill({ json: { history: {
      entries: [second ? entry(secondId, 'Travel older') : entry(firstId, 'Travel newer')],
      nextCursor: second ? null : { date: '2025-01-15', id: firstId },
    } } })
  })
  await page.goto(`./e2e/fixtures/accountingWorkspace.html?mode=api&company=${companyId}`)
  await page.getByRole('tab', { name: 'Journal History' }).click()
  await page.getByLabel('Search journal history').fill('travel')
  await expect(page.getByText('Travel newer')).toBeVisible()
  await page.getByRole('button', { name: 'Load more entries' }).click()
  await expect(page.getByText('Travel older')).toBeVisible()
  expect(historyRequests.filter((query) => new URLSearchParams(query).get('search') === 'travel')).toHaveLength(2)
})

test('paginates and searches audit history across server pages', async ({ page }) => {
  const companyId = 'c0ffee00-0000-4000-8000-000000000002'
  const id = 'c0ffee00-0000-4000-8000-000000000003'
  const olderId = 'c0ffee00-0000-4000-8000-000000000004'
  const actorId = 'c0ffee00-0000-4000-8000-000000000005'
  const cursor = { timestamp: '2025-01-15T12:34:56.123456Z', id, source: 'journal' }
  const event = (eventId: string, memo: string) => ({
    id: eventId, recordId: id, actorId, actorName: eventId === id ? 'Fictional Bookkeeper' : null,
    action: 'journal.update', memo, reference: 'JE-001', previousReference: 'JE-000',
    date: '2025-01-15', previousDate: '2025-01-14', source: 'journal',
    reason: null, previousVersion: 1, resultingVersion: 2, createdAt: '2025-01-15T12:34:56.123Z',
    details: {
      previous: { date: '2025-01-14', reference: 'JE-000', memo: 'Before' },
      current: { date: '2025-01-15', reference: 'JE-001', memo: 'After' },
    },
  })
  const auditQueries: string[] = []
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: {
    configured: true, authenticated: true, user: { sub: 'fictional-owner' }, csrfToken: 'fictional-token',
  } }))
  await page.route('**/api/ledger/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/accounts')) return route.fulfill({ json: { accounts: [] } })
    if (url.pathname.endsWith('/periods')) return route.fulfill({ json: { periods: [] } })
    if (url.pathname.endsWith('/journal-history')) return route.fulfill({ json: { history: { entries: [], nextCursor: null } } })
    auditQueries.push(url.search)
    const search = url.searchParams.get('search')
    if (search === 'fail') return route.fulfill({ status: 503, json: { error: 'Test failure' } })
    if (search === 'missing') return route.fulfill({ json: { events: [], nextCursor: null } })
    if (search === 'rare') return route.fulfill({ json: { events: [event(olderId, 'Rare older event')], nextCursor: null } })
    if (search === 'Fictional Bookkeeper') return route.fulfill({ json: { events: [event(id, 'Newer event')], nextCursor: null } })
    if (url.searchParams.has('beforeId')) return route.fulfill({ json: { events: [event(olderId, 'Older event')], nextCursor: null } })
    await new Promise((resolve) => setTimeout(resolve, 200))
    return route.fulfill({ json: { events: [event(id, 'Newer event')], nextCursor: cursor } })
  })
  await page.goto(`./e2e/fixtures/accountingWorkspace.html?mode=api&company=${companyId}`)
  await page.getByRole('tab', { name: 'Journal History' }).click()
  await expect(page.getByText('Loading journal audit history...')).toBeVisible()
  const audit = page.getByRole('region', { name: 'Journal audit history' })
  await expect(audit.getByText('Newer event', { exact: false })).toBeVisible()
  const newerEvent = audit.getByRole('listitem').filter({ hasText: 'Newer event' })
  await expect(newerEvent).toContainText('Date and time')
  await expect(newerEvent).toContainText('Action')
  await expect(newerEvent).toContainText('Performed by')
  await expect(newerEvent).toContainText(`Fictional Bookkeeper (ID: ${actorId})`)
  await expect(newerEvent).toContainText('Journal reference')
  await expect(newerEvent).toContainText('Description')
  await expect(newerEvent).toContainText('Change details')
  await newerEvent.getByText('View change details').click()
  await expect(newerEvent.getByText('Previous: Date: 2025-01-14 · Reference: JE-000 · Description: Before')).toBeVisible()
  await expect(newerEvent.getByText('Updated: Date: 2025-01-15 · Reference: JE-001 · Description: After')).toBeVisible()
  await audit.getByRole('button', { name: 'Load more audit events' }).click()
  await expect(audit.getByText('Older event', { exact: false })).toBeVisible()
  const olderEvent = audit.getByRole('listitem').filter({ hasText: 'Older event' })
  await expect(olderEvent).toContainText(`Unknown user (ID: ${actorId})`)
  await expect(audit.getByText('End of audit history.')).toBeVisible()
  expect(auditQueries.some((query) => new URLSearchParams(query).get('beforeTimestamp') === cursor.timestamp)).toBe(true)
  await page.getByLabel('Search journal audit history').fill('rare')
  await expect(audit.getByText('Rare older event', { exact: false })).toBeVisible()
  await page.getByLabel('Search journal audit history').fill('Fictional Bookkeeper')
  await expect(audit.getByText('Newer event', { exact: false })).toBeVisible()
  await page.getByLabel('Search journal audit history').fill('missing')
  await expect(audit.getByText('No audit events match this search.')).toBeVisible()
  await page.getByLabel('Search journal audit history').fill('fail')
  await expect(audit.getByRole('alert')).toContainText('unavailable')
})

test('fixture switches providers without using demo company identifiers for the API', async ({ page }) => {
  const companyId = 'c0ffee00-0000-4000-8000-000000000002'
  const requestedPaths: string[] = []
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: {
    configured: true, authenticated: true, user: { sub: 'fictional-owner', email: 'fictional@example.invalid' },
    csrfToken: 'fictional-token',
  } }))
  await page.route('**/api/ledger/**', (route) => {
    const url = new URL(route.request().url())
    requestedPaths.push(url.pathname)
    if (url.pathname.endsWith('/accounts')) return route.fulfill({ json: { accounts: [] } })
    if (url.pathname.endsWith('/periods')) return route.fulfill({ json: { periods: [] } })
    return route.fulfill({ json: { history: { entries: [], nextCursor: null } } })
  })
  await page.goto(`./e2e/fixtures/accountingWorkspace.html?mode=switch&company=${companyId}`)
  await expect(page.getByText('Changes are temporary', { exact: false })).toBeVisible()
  await page.getByLabel('Workspace data provider').selectOption('api')
  await expect(page.getByText('Connected test API.', { exact: false })).toBeVisible()
  await expect.poll(() => requestedPaths.length).toBe(3)
  expect(requestedPaths.every((path) => path.startsWith(`/api/ledger/${companyId}/`))).toBe(true)
  await page.getByLabel('Workspace data provider').selectOption('fictional')
  await expect(page.getByText('Changes are temporary', { exact: false })).toBeVisible()
})

test('provider switch rejects a bypass session before making ledger requests', async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({ json: {
    configured: true, authenticated: true, devBypass: true, csrfToken: 'fictional-token',
  } }))
  let ledgerRequests = 0
  await page.route('**/api/ledger/**', (route) => { ledgerRequests++; return route.abort() })
  await page.goto('./e2e/fixtures/accountingWorkspace.html?mode=switch&company=c0ffee00-0000-4000-8000-000000000002')
  await page.getByLabel('Workspace data provider').selectOption('api')
  await expect(page.getByRole('alert')).toContainText('real authenticated session')
  expect(ledgerRequests).toBe(0)
  await page.getByLabel('Workspace data provider').selectOption('fictional')
  await expect(page.getByRole('heading', { name: 'Chart of accounts' })).toBeVisible()
})
