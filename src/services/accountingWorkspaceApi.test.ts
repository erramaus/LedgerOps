import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccountingWorkspaceApiProvider } from './accountingWorkspaceApi'
import { setCsrfToken } from './apiClient'

const company = 'c0ffee00-0000-4000-8000-000000000001'
const firm = 'c0ffee00-0000-4000-8000-000000000002'
const id = 'c0ffee00-0000-4000-8000-000000000003'
const account = { firmId: firm, companyId: company, id, code: '1000', name: 'Cash', accountClass: 'asset', status: 'active', version: 1 }
const period = { firmId: firm, companyId: company, key: '2025-01', startDate: '2025-01-01', endDate: '2025-01-31', status: 'open', version: 1 }
const entry = { firmId: firm, companyId: company, id, periodKey: '2025-01', date: '2025-01-15', memo: 'Test', status: 'draft', version: 1, lines: [], createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' }
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(null) })

describe('accounting workspace API adapter', () => {
  it('loads scoped data, follows history cursors and attaches session CSRF to writes', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/accounts')) return response({ accounts: [account] })
      if (url.endsWith('/periods')) return response({ periods: [period] })
      if (url.includes('/journal-history')) return response({ history: { entries: [entry], nextCursor: url.includes('beforeDate') ? null : { date: entry.date, id } } })
      if (url.endsWith('/validation')) return response({ valid: true, version: 1 })
      if (init?.method === 'DELETE') return response({ entry: { id, status: 'deleted', version: 2 } })
      return response({ entry })
    })
    vi.stubGlobal('fetch', fetch)
    setCsrfToken('session-csrf')
    const api = createAccountingWorkspaceApiProvider()
    const data = await api.load(company)
    expect(data.accounts).toEqual([account])
    expect((await api.history(company, data.nextCursor!, ' travel & supplies ')).nextCursor).toBeNull()
    const historyUrl = fetch.mock.calls.find(([url]) => url.includes('beforeDate'))?.[0]
    expect(historyUrl && new URL(historyUrl, 'http://localhost').searchParams.get('search')).toBe('travel & supplies')
    expect(await api.validate(company, id)).toEqual({ valid: true, version: 1 })
    await api.create(company, { date: entry.date, memo: 'Test', expectedPeriodVersion: 1, lines: [] })
    await api.edit(company, id, { expectedVersion: 1, memo: 'Test', lines: [] })
    await api.remove(company, id, 1, 'Duplicate')
    const writes = fetch.mock.calls.filter(([, init]) => init?.method)
    expect(writes).toHaveLength(4)
    for (const [, init] of writes) expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('session-csrf')
  })

  it.each([[401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [409, 'CONFLICT'], [400, 'INVALID'], [503, 'UNAVAILABLE']] as const)(
    'maps HTTP %s to %s', async (status, code) => {
      vi.stubGlobal('fetch', vi.fn(async () => response({ error: 'Test failure' }, status)))
      await expect(createAccountingWorkspaceApiProvider().history(company)).rejects.toMatchObject({ code })
    },
  )
  it('rejects unauthorized company identifiers and cross-company response records', async () => {
    const fetch = vi.fn(async (url: string) => url.endsWith('/accounts') ? response({ accounts: [{ ...account, companyId: firm }] })
      : url.endsWith('/periods') ? response({ periods: [period] }) : response({ history: { entries: [], nextCursor: null } }))
    vi.stubGlobal('fetch', fetch)
    await expect(createAccountingWorkspaceApiProvider().load('abc-plumbing')).rejects.toMatchObject({ code: 'INVALID' })
    expect(fetch).not.toHaveBeenCalled()
    await expect(createAccountingWorkspaceApiProvider().load(company)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
  it('reports network failures explicitly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('test network failure') }))
    await expect(createAccountingWorkspaceApiProvider().history(company)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
  it('validates journal audit responses before displaying them', async () => {
    const audit = { id, recordId: id, actorId: firm, actorName: 'Fictional Bookkeeper', action: 'journal.delete', memo: 'Test', reason: 'Duplicate', source: 'journal', details: {},
      previousVersion: 1, resultingVersion: 2, createdAt: '2025-01-01T00:00:00.000Z' }
    vi.stubGlobal('fetch', vi.fn(async () => response({ events: [audit], nextCursor: null })))
    const api = createAccountingWorkspaceApiProvider()
    await expect(api.audit!(company)).resolves.toEqual({ events: [audit], nextCursor: null })
    vi.stubGlobal('fetch', vi.fn(async () => response({ events: [{ ...audit, actorId: 'invalid' }], nextCursor: null })))
    await expect(api.audit!(company)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    vi.stubGlobal('fetch', vi.fn(async () => response({ events: [{ ...audit, actorName: 42 }], nextCursor: null })))
    await expect(api.audit!(company)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
  it('sends exact audit cursors and search terms and rejects malformed cursors', async () => {
    const cursor = { timestamp: '2025-01-01T00:00:00.123456Z', id, source: 'journal' as const }
    const fetch = vi.fn(async (_url: string) => response({ events: [], nextCursor: cursor }))
    vi.stubGlobal('fetch', fetch)
    const api = createAccountingWorkspaceApiProvider()
    await expect(api.audit!(company, cursor, ' travel & supplies ')).resolves.toEqual({ events: [], nextCursor: cursor })
    const url = new URL(fetch.mock.calls[0][0] as string, 'http://localhost')
    expect(url.searchParams.get('beforeTimestamp')).toBe(cursor.timestamp)
    expect(url.searchParams.get('beforeSource')).toBe('journal')
    expect(url.searchParams.get('search')).toBe('travel & supplies')
    vi.stubGlobal('fetch', vi.fn(async () => response({ events: [], nextCursor: { ...cursor, timestamp: '2025-02-30T00:00:00.123456Z' } })))
    await expect(api.audit!(company)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
  it('sends authenticated account changes and rejects malformed or cross-company results', async () => {
    const managed = { ...account, description: 'Travel', systemManaged: false, hasJournalReferences: false }
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => response({
      account: init?.method === 'POST' && _url.endsWith('/archive') ? { ...managed, status: 'inactive', version: 2 } : managed,
    }))
    vi.stubGlobal('fetch', fetch)
    setCsrfToken('session-csrf')
    const api = createAccountingWorkspaceApiProvider()
    const input = { code: '1000', name: 'Cash', description: 'Travel', accountClass: 'asset' as const }
    await api.createAccount!(company, input)
    await api.editAccount!(company, id, 1, input)
    await api.archiveAccount!(company, id, 1)
    for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('session-csrf')
    vi.stubGlobal('fetch', vi.fn(async () => response({ account: { ...managed, companyId: firm } })))
    await expect(api.createAccount!(company, input)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
})
