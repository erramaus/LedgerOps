import { describe, expect, it, vi } from 'vitest'
import { getAdditionalDemoCompany } from '../shared/demoCompanyBooks.js'
import { createRecord } from '../shared/demoEntries.js'
import { MemoryClientRequestStore, type RequestDetails } from './clientRequestStore.js'
import { MemoryDemoEntryStore } from './demoEntryStore.js'
import { MemoryDemoPaymentStore } from './demoPaymentStore.js'
import { inspectReceiptCandidate } from './receiptMatchPreflight.js'

const scope = { source: 'demo' as const, clientId: 'green-leaf-landscaping' }
const fixture = getAdditionalDemoCompany(scope.clientId)!.transactions.find((item) => item.id.startsWith(`${scope.clientId}-card-supplies-`))!

async function setup() {
  const requests = new MemoryClientRequestStore()
  const entries = new MemoryDemoEntryStore()
  const payments = new MemoryDemoPaymentStore()
  const created = await requests.create(scope, {
    requestType: 'Missing Receipt', question: 'Receipt please', priority: 'High', relatedTransactionId: fixture.id,
  }, 'Waiting for Client', {})
  const details = await requests.change(scope, created.request.id, 1, { kind: 'document-added', document: {
    name: 'Simulated receipt metadata', type: 'Receipt', vendor: fixture.payee,
    amount: (fixture.amountCents / 100).toFixed(2), date: fixture.date, relatedTransactionId: fixture.id,
  } }, {})
  if (!details) throw new Error('Expected receipt metadata to be saved.')
  const check = (changed: RequestDetails | null = details, overrides: Partial<{ clientId: string; source: 'demo' | 'quickbooks'; requestId: string; documentId: string; transactionId: string; version: number }> = {}) =>
    inspectReceiptCandidate({ source: overrides.source ?? 'demo', clientId: overrides.clientId ?? scope.clientId },
      overrides.requestId ?? details.request.id, overrides.documentId ?? details.documents[0].id,
      overrides.transactionId ?? fixture.id, overrides.version ?? details.request.version, changed, entries, payments)
  return { requests, entries, details, check }
}

describe('receipt candidate preflight (not match authorization)', () => {
  it('accepts a complete, correctly scoped fixture snapshot', async () => {
    const { check } = await setup()
    expect(await check()).toMatchObject({ ok: true, candidate: { transaction: { id: fixture.id, clientId: scope.clientId, sourceType: 'demo-fixture' }, vendor: fixture.payee } })
  })

  it('rejects wrong scope, request, transaction, document and version', async () => {
    const { check } = await setup()
    for (const override of [
      { clientId: 'abc-plumbing' }, { source: 'quickbooks' as const }, { requestId: 'wrong' },
      { documentId: 'wrong' }, { transactionId: 'wrong' }, { version: 1 },
    ]) expect((await check(undefined, override)).ok).toBe(false)
  })

  it('rejects incomplete or inconsistent receipt details and statuses', async () => {
    const { details, check } = await setup()
    for (const change of [
      { vendor: '' }, { amount: '' }, { amount: 'invalid' }, { amount: '1.001' },
      { amount: '0' }, { date: 'not-a-date' }, { name: '' }, { type: 'Bank Statement' as const },
      { vendor: 'Wrong vendor' }, { amount: '999999.99' }, { relatedTransactionId: 'wrong' },
      { matchStatus: 'Matched' as const, matchedTransactionId: fixture.id }, { reviewStatus: 'Rejected' as const },
    ]) {
      const changed = structuredClone(details)
      Object.assign(changed.documents[0], change)
      expect((await check(changed)).ok).toBe(false)
    }
    for (const status of ['Draft', 'Completed'] as const) {
      const changed = structuredClone(details)
      changed.request.status = status
      expect((await check(changed)).ok).toBe(false)
    }
    const changed = structuredClone(details)
    changed.request.requestType = 'Custom Question'
    expect((await check(changed)).ok).toBe(false)
  })

  it('rejects registry identity collisions across clients and propagates store failures', async () => {
    const { entries, check } = await setup()
    await entries.put(createRecord(fixture.id, 'abc-plumbing', {
      accountId: 'chase-card', type: 'charge', date: fixture.date, payee: fixture.payee,
      amountCents: fixture.amountCents, categoryId: 'materials', memo: '',
    }, 'Bookkeeper', '2026-08-20T12:00:00.000Z'), 0)
    expect(await check()).toEqual({ ok: false, reason: 'The transaction identity is unavailable or ambiguous.' })
    vi.spyOn(entries, 'list').mockRejectedValue(new Error('Registry unavailable'))
    await expect(check()).rejects.toThrow('Registry unavailable')
  })

  it('does not support other fixture types or manual entry identities', async () => {
    const { entries, details, check } = await setup()
    const otherFixture = getAdditionalDemoCompany(scope.clientId)!.transactions.find((item) => item.id.includes('-payroll-'))!
    const changed = structuredClone(details)
    changed.request.relatedTransactionId = otherFixture.id
    changed.documents[0].relatedTransactionId = otherFixture.id
    expect(await check(changed, { transactionId: otherFixture.id })).toMatchObject({ ok: false })
    const manualId = 'manual-entry-1'
    await entries.put(createRecord(manualId, scope.clientId, {
      accountId: 'checking', type: 'charge', date: fixture.date, payee: fixture.payee,
      amountCents: fixture.amountCents, categoryId: 'materials', memo: '',
    }, 'Bookkeeper', '2026-08-20T12:00:00.000Z'), 0)
    changed.request.relatedTransactionId = manualId
    changed.documents[0].relatedTransactionId = manualId
    expect(await check(changed, { transactionId: manualId })).toMatchObject({ ok: false })
  })

  it('never makes the advisory candidate sufficient for receipt completion', async () => {
    const { requests, details, check } = await setup()
    expect((await check()).ok).toBe(true)
    expect(await requests.change(scope, details.request.id, details.request.version, { kind: 'status-changed', status: 'Completed' }, {})).toBeNull()
    expect(await requests.get(scope, details.request.id)).toEqual(details)
  })
})
