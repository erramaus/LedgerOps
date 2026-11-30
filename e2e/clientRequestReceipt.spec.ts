import { expect, test } from '@playwright/test'
import { FakeClientRequests, mockApp } from './support'

test('saves simulated receipt metadata after confirmation without claiming a match or upload', async ({ page }) => {
  const fake = new FakeClientRequests()
  const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
  const created = await fake.store.create(scope, {
    requestType: 'Missing Receipt', requestedDocumentType: 'Receipt', question: 'Receipt needed', priority: 'High',
    relatedTransactionId: 'txn-002', relatedTransaction: 'Home Depot', relatedAmount: '$341.22',
  }, 'Waiting for Client', {})
  await mockApp(page, { clientRequests: fake })
  await page.goto('./')
  await page.locator('nav.main-nav').getByRole('button', { name: 'Client Requests' }).click()
  await page.getByRole('button', { name: /Simulated Client View/ }).click()
  await page.getByTestId('request-card').getByRole('button', { name: 'View Request' }).click()
  const actions = page.getByRole('region', { name: 'Server request actions' })
  const save = actions.getByRole('button', { name: 'Save simulated receipt metadata' })
  await expect(save).toBeDisabled()
  await actions.getByLabel('Receipt name').fill('Home Depot receipt')
  await actions.getByLabel('Receipt vendor').fill('Home Depot')
  await actions.getByLabel('Receipt amount').fill('341.22')
  await actions.getByLabel('Receipt date').fill('2026-08-28')
  await page.route('**/api/client-requests/demo/abc-plumbing/requests/*/documents', async (route) => {
    await route.fulfill({ status: 400, json: { error: 'Test failure.' } })
  })

  await save.click()
  await expect(actions.getByRole('alert')).toContainText('Test failure.')
  await expect(actions.getByLabel('Receipt vendor')).toHaveValue('Home Depot')
  expect((await fake.store.get(scope, created.request.id))?.documents).toHaveLength(0)
  await page.unroute('**/api/client-requests/demo/abc-plumbing/requests/*/documents')
  await save.click()
  await expect(actions.getByRole('status')).toContainText('No file was uploaded')
  const saved = await fake.store.get(scope, created.request.id)
  expect(saved?.documents[0]).toMatchObject({ name: 'Home Depot receipt', vendor: 'Home Depot', amount: '341.22', date: '2026-08-28', matchStatus: 'Unmatched', relatedTransactionId: 'txn-002' })
  expect(saved?.activity.at(-1)?.kind).toBe('document-added')
  await page.reload()
  await page.locator('nav.main-nav').getByRole('button', { name: 'Client Requests' }).click()
  await page.getByTestId('request-card').getByRole('button', { name: 'View Request' }).click()
  await expect(page.getByText('Home Depot receipt', { exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Server request actions' }).getByRole('button', { name: 'Complete Request' })).toBeDisabled()
  expect(await fake.store.get({ source: 'demo', clientId: 'smith-construction' }, created.request.id)).toBeNull()
})

test('does not present a legacy matched flag as a verified receipt match', async ({ page }) => {
  const fake = new FakeClientRequests()
  const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
  const created = await fake.store.create(scope, { requestType: 'Missing Receipt', question: 'Legacy receipt', priority: 'High' }, 'Waiting for Client', {})
  await fake.store.change(scope, created.request.id, 1, { kind: 'document-added', document: {
    name: 'Old receipt', type: 'Receipt', matchStatus: 'Matched', matchedTransactionId: 'txn-002',
  } }, {})
  await mockApp(page, { clientRequests: fake })
  await page.goto('./')
  await page.locator('nav.main-nav').getByRole('button', { name: 'Client Requests' }).click()
  await page.getByTestId('request-card').getByRole('button', { name: 'View Request' }).click()
  await expect(page.getByText('Match claim not verified')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Server request actions' }).getByRole('button', { name: 'Complete Request' })).toBeDisabled()
})
