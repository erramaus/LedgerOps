import { afterEach, describe, expect, it, vi } from 'vitest'
import { documentStatus, loadLocalList, localMoney, outstandingTotal, overdueItems, parseLocalReport, purchaseReview, unusualRecords, type LocalRecord } from './localQuickBooksData'

const record = (input: Partial<LocalRecord> = {}): LocalRecord => ({
  id: 'one', name: '', date: '', documentNumber: '', amount: 100, accountType: '', counterparty: '',
  dueDate: '2026-01-10', balance: 40, description: '', currency: 'USD', currentBalance: null, active: null,
  accountIds: [], lines: [], categoryStatus: 'unavailable', ...input,
})
afterEach(() => vi.unstubAllGlobals())

describe('local Sandbox bookkeeping facts', () => {
  it('distinguishes settlement from payment and refuses to invent missing due dates or balances', () => {
    expect(documentStatus(record(), '2026-01-11')).toBe('Partly settled; overdue')
    expect(documentStatus(record({ balance: 0 }), '2026-01-11')).toBe('Settled balance')
    expect(documentStatus(record({ balance: -1 }), '2026-01-11')).toBe('Credit balance')
    expect(documentStatus(record({ balance: null }), '2026-01-11')).toBe('Unavailable')
    expect(documentStatus(record({ dueDate: '2026-02-30' }), '2026-03-01')).toBe('Partly settled; due date unavailable')
    expect(overdueItems({ items: [record(), record({ id: 'two', dueDate: '' })], complete: true }, '2026-01-11')).toHaveLength(1)
  })

  it('never aggregates incomplete, unknown, credit or mixed currency balances', () => {
    const item = record()
    expect(outstandingTotal({ items: [item], complete: true })).toEqual({ cents: 4000, currency: 'USD' })
    expect(outstandingTotal({ items: [item], complete: false })).toBeNull()
    for (const other of [record({ balance: null }), record({ balance: -1 }), record({ currency: '' }), record({ currency: 'EUR' })]) {
      expect(outstandingTotal({ items: [item, other], complete: true })).toBeNull()
    }
    expect(localMoney(null, 'USD')).toBe('Unavailable')
    expect(localMoney(20, '')).toContain('Currency unavailable')
  })

  it('only flags large amounts against enough same-currency client history', () => {
    const items = Array.from({ length: 5 }, (_, index) => record({ id: String(index), amount: 100 }))
    expect(unusualRecords([...items, record({ id: 'large', amount: 300 })])).toEqual(new Set(['large']))
    expect(unusualRecords([...items, record({ id: 'large', amount: 300, currency: 'EUR' })]).size).toBe(0)
    expect(unusualRecords([...items.slice(0, 4), record({ id: 'large', amount: 300 })]).size).toBe(0)
  })

  it('flags duplicate candidates and unavailable evidence without guessing missing values', () => {
    const items = [record({ id: 'a', date: '2026-01-02', counterparty: 'Vendor' }),
      record({ id: 'b', date: '2026-01-02', counterparty: 'vendor' }),
      record({ id: 'c', date: '', amount: null, counterparty: '' })]
    const result = purchaseReview(items)
    expect(result[0].evidence).toContain('Same date, amount, currency and counterparty as another purchase; compare')
    expect(result[1].evidence).toContain('Same date, amount, currency and counterparty as another purchase; compare')
    expect(result[2].evidence).toEqual(['Transaction date unavailable', 'Amount unavailable', 'Counterparty unavailable'])
  })

  it('loads more than 1000 records and rejects duplicates and changing counts', async () => {
    let page = 0
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/count?')) return Response.json({ count: 1201 })
      page++
      const length = page === 13 ? 1 : 100
      return Response.json({ items: Array.from({ length }, (_, index) => record({ id: `${page}-${index}` })), hasMore: length === 100 })
    })
    vi.stubGlobal('fetch', fetch)
    const list = await loadLocalList('client-a', 'Invoice')
    expect(list.complete).toBe(true)
    expect(list.items).toHaveLength(1201)
    expect(fetch).toHaveBeenCalledTimes(15)
    expect(fetch.mock.calls[1][0]).toContain('/api/local-quickbooks/client-a/records?entity=Invoice')
    fetch.mockImplementation(async (input) => String(input).includes('/count?') ? Response.json({ count: 201 }) : Response.json({
      items: Array.from({ length: 100 }, (_, index) => record({ id: String(index) })), hasMore: true,
    }))
    await expect(loadLocalList('client-b', 'Invoice')).rejects.toThrow('changed while loading')
    let counts = 0
    fetch.mockImplementation(async (input) => String(input).includes('/count?')
      ? Response.json({ count: ++counts === 1 ? 0 : 1 })
      : Response.json({ items: [], hasMore: false }))
    await expect(loadLocalList('client-b', 'Invoice')).rejects.toThrow('changed while loading')
    fetch.mockImplementation(async () => Response.json({ count: 0 }))
    expect(await loadLocalList('client-b', 'Invoice')).toEqual({ items: [], complete: true })
    fetch.mockImplementation(async () => Response.json({ count: 50001 }))
    await expect(loadLocalList('client-b', 'Invoice')).rejects.toThrow('complete paginated list cannot be verified')
  })

  it('does not continue loading pages after the client scope is cancelled', async () => {
    const controller = new AbortController()
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/count?')) return Response.json({ count: 100 })
      controller.abort()
      return Response.json({ items: Array.from({ length: 100 }, (_, index) => record({ id: String(index) })), hasMore: true })
    })
    vi.stubGlobal('fetch', fetch)
    await expect(loadLocalList('client-a', 'Purchase', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('surfaces count and page failures without returning a partial list', async () => {
    const fetch = vi.fn(async () => Response.json({ error: 'Count unavailable.' }, { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    await expect(loadLocalList('client-a', 'Purchase')).rejects.toThrow('Count unavailable.')
    fetch.mockImplementation(async (input?: RequestInfo | URL) => String(input).includes('/count?')
      ? Response.json({ count: 101 }) : Response.json({ error: 'Page unavailable.' }, { status: 503 }))
    await expect(loadLocalList('client-a', 'Purchase')).rejects.toThrow('Page unavailable.')
  })

  it('does not verify a period-based report when the start date is absent', () => {
    const report = parseLocalReport('profit-loss', 'Profit and Loss', {
      Header: { EndPeriod: '2026-01-31' },
      Columns: { Column: [{ ColType: 'Account' }, { ColType: 'Money' }] },
      Rows: { Row: [] },
    }, '2026-01-01', '2026-01-31')
    expect(report.checks.find((check) => check.id === 'period')?.status).toBe('unavailable')
  })
})
