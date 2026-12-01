import { describe, expect, it } from 'vitest'
import { OTHER_DEMO_COMPANIES } from '../shared/demoCompanyBooks.js'
import { DEMO_RESET_CLIENTS } from '../shared/demoReset.js'
import { companyTransactions } from '../src/services/demoCompanyData.js'
import { applyLineChanges, getLines } from '../src/services/transactionReview.js'
import { MemoryDemoEntryStore } from './demoEntryStore.js'
import { MemoryDemoJournalStore } from './demoJournalStore.js'
import { MemoryDemoPaymentStore } from './demoPaymentStore.js'
import { MemoryDemoResetRepository } from './demoReset.js'
import { MemoryDemoWorkpaperStore } from './demoWorkpaperStore.js'
import { MemoryMonthEndStore } from './monthEndStore.js'
import { MemoryReconciliationStore } from './reconciliationStore.js'
import { lookupReceiptFixture, validateReceiptFixtureIdentities } from './receiptFixtureRegistry.js'

const ids = [
  'green-leaf-landscaping',
  'smith-construction',
  'johnson-dental',
  'acme-consulting',
]
const idFor = (clientId: string) => `${clientId}-card-supplies-202608`
const eligibilityIds: Record<string, string> = {
  'green-leaf-landscaping': 'receipt-fixture-v1:6af68b16-169d-48e0-af16-754a9bfe06ad',
  'smith-construction': 'receipt-fixture-v1:e45cb1e8-c5e7-459a-a6c7-31732e1707fb',
  'johnson-dental': 'receipt-fixture-v1:2b35cb4a-0b0c-4746-96cf-3f61a5db817c',
  'acme-consulting': 'receipt-fixture-v1:4beaf61d-a1fa-4f89-9d52-32924450b4df',
}
const lookup = (clientId: string) => lookupReceiptFixture('demo-fixture', clientId, eligibilityIds[clientId])

describe('immutable receipt fixture registry', () => {
  it('resolves four stable, unique fixture identities with pinned evidence and ownership', () => {
    const records = ids.map((clientId) => {
      const result = lookup(clientId)
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('Expected supported fixture.')
      return result.transaction
    })
    expect(new Set(records.map((record) => record.id)).size).toBe(4)
    expect(new Set(records.map((record) => record.eligibilityId)).size).toBe(4)
    expect(records[0]).toEqual({
      eligibilityId: eligibilityIds[ids[0]],
      id: 'green-leaf-landscaping-card-supplies-202608', clientId: ids[0], source: 'demo-fixture',
      date: '2026-08-06', vendor: 'GreenFleet Fuel', amountCents: 43000, description: 'Landscaping tools and supplies',
      evidence: { schema: 'ledgerops-demo-fixture-v1', sha256: 'b2be17bdaa15f3deedc99f582d9908f605e0217230009c1a78d946785375f8ce' },
    })
    for (const record of records) {
      expect(record.id).toBe(idFor(record.clientId))
      expect(record.eligibilityId).toBe(eligibilityIds[record.clientId])
      expect(record.eligibilityId).not.toBe(record.id)
      expect(lookup(record.clientId)).toEqual({ ok: true, transaction: record })
      expect(lookupReceiptFixture('demo-fixture', ids.find((id) => id !== record.clientId)!, record.eligibilityId))
        .toEqual({ ok: false, reason: 'unsupported-identity' })
      expect(lookupReceiptFixture('demo-fixture', record.clientId, record.id))
        .toEqual({ ok: false, reason: 'unsupported-identity' })
    }
  })

  it('returns immutable values and evidence, independent of browser-like copies', () => {
    const result = lookup(ids[0])
    if (!result.ok) throw new Error('Expected supported fixture.')
    expect(Object.isFrozen(result.transaction)).toBe(true)
    expect(Object.isFrozen(result.transaction.evidence)).toBe(true)
    expect(Reflect.set(result.transaction, 'amountCents', 1)).toBe(false)
    expect(Reflect.set(result.transaction, 'eligibilityId', 'forged')).toBe(false)
    expect(Reflect.set(result.transaction.evidence, 'sha256', 'forged')).toBe(false)
    const browserCopy = { ...result.transaction, vendor: 'Different vendor', amountCents: 1 }
    expect(browserCopy.amountCents).toBe(1)
    expect(lookup(ids[0])).toEqual(result)
  })

  it('keeps browser transaction edits separate from server fixture evidence', () => {
    for (const clientId of ids) {
      const company = OTHER_DEMO_COMPANIES.find((item) => item.clientId === clientId)!
      const browserTransaction = companyTransactions(company).find((item) => item.id === idFor(clientId))!
      const before = lookup(clientId)
      const change = { lineId: getLines(browserTransaction)[0].id, category: 'A different category' }
      const edited = applyLineChanges(browserTransaction, [change])
      expect(edited.category).toBe(change.category)
      expect(edited.id).toBe(browserTransaction.id)
      expect(lookupReceiptFixture('browser', clientId, eligibilityIds[clientId])).toEqual({ ok: false, reason: 'unsupported-source' })
      expect(lookupReceiptFixture('demo-fixture', clientId, edited.id)).toEqual({ ok: false, reason: 'unsupported-identity' })
      expect(lookup(clientId)).toEqual(before)
    }
  })

  it('rejects duplicate or invalid manifest identities and transaction identities', () => {
    const identity = {
      eligibilityId: eligibilityIds[ids[0]], clientId: ids[0], id: idFor(ids[0]), sha256: 'a'.repeat(64),
    }
    const other = { eligibilityId: eligibilityIds[ids[1]], clientId: ids[1], id: idFor(ids[1]), sha256: 'b'.repeat(64) }
    expect(() => validateReceiptFixtureIdentities([identity, other])).not.toThrow()
    for (const invalid of [
      [identity, { ...other, eligibilityId: identity.eligibilityId }],
      [identity, { ...other, id: identity.id }],
      [identity, { ...other, id: identity.eligibilityId }],
      [identity, { ...other, eligibilityId: other.id }],
      [identity, { ...other, sha256: 'invalid' }],
    ]) expect(() => validateReceiptFixtureIdentities(invalid)).toThrow('identities are invalid or ambiguous')
  })

  it('fails closed when an eligibility identity collides with a generated transaction', () => {
    const other = OTHER_DEMO_COMPANIES.find((item) => item.clientId === ids[1])!
    const fixture = other.transactions[0]
    other.transactions.push({ ...fixture, id: eligibilityIds[ids[0]] })
    try {
      expect(() => lookup(ids[0])).toThrow('eligibility identity conflicts')
    } finally {
      other.transactions.pop()
    }
  })

  it('fails closed if the generated fixture is edited, removed, or duplicated', () => {
    const company = OTHER_DEMO_COMPANIES.find((item) => item.clientId === ids[0])!
    const fixture = company.transactions.find((item) => item.id === idFor(ids[0]))!
    const original = { ...fixture }
    const index = company.transactions.indexOf(fixture)
    try {
      for (const change of [
        { payee: 'Changed vendor' }, { amountCents: fixture.amountCents + 1 },
        { date: '2026-08-07' }, { description: 'Changed description' },
      ]) {
        Object.assign(fixture, change)
        expect(() => lookup(ids[0])).toThrow('evidence has changed')
        Object.assign(fixture, original)
      }
      fixture.id = 'changed-id'
      expect(() => lookup(ids[0])).toThrow('identity or ownership is ambiguous')
      fixture.id = original.id
      company.transactions.splice(index, 1)
      expect(() => lookup(ids[0])).toThrow('identity or ownership is ambiguous')
      company.transactions.splice(index, 0, fixture)
      const other = OTHER_DEMO_COMPANIES.find((item) => item.clientId === ids[1])!
      other.transactions.push({ ...fixture })
      expect(() => lookup(ids[0])).toThrow('identity or ownership is ambiguous')
      other.transactions.pop()
    } finally {
      Object.assign(fixture, original)
      const other = OTHER_DEMO_COMPANIES.find((item) => item.clientId === ids[1])!
      const duplicate = other.transactions.findIndex((item) => item.id === fixture.id)
      if (duplicate >= 0) other.transactions.splice(duplicate, 1)
      company.transactions.splice(0, company.transactions.length, ...company.transactions.filter((item) => item !== fixture && item.id !== fixture.id))
      company.transactions.splice(index, 0, fixture)
    }
    expect(lookup(ids[0]).ok).toBe(true)
  })

  it('rejects browser-only, QuickBooks, manual entry, payment and unsupported fixture IDs', () => {
    for (const source of ['demo', 'quickbooks', 'browser', 'demo-manual-entry', 'demo-payment']) {
      expect(lookupReceiptFixture(source, ids[0], eligibilityIds[ids[0]])).toEqual({ ok: false, reason: 'unsupported-source' })
    }
    for (const id of [idFor(ids[0]), 'txn-002', 'entry-123', 'payment-123', 'payment-123-reversal', `${ids[0]}-fuel-202608`, '']) {
      expect(lookupReceiptFixture('demo-fixture', ids[0], id)).toEqual({ ok: false, reason: 'unsupported-identity' })
    }
  })

  it('preserves the same fixture evidence through reset of every demo company', async () => {
    const before = ids.map(lookup)
    const stores = {
      entries: new MemoryDemoEntryStore(), journals: new MemoryDemoJournalStore(),
      payments: new MemoryDemoPaymentStore(), workpapers: new MemoryDemoWorkpaperStore(),
      reconciliations: new MemoryReconciliationStore(), monthEnd: new MemoryMonthEndStore(),
    }
    await new MemoryDemoResetRepository(stores).reset(DEMO_RESET_CLIENTS.map((client) => client.id))
    expect(ids.map(lookup)).toEqual(before)
  })
})
