import { afterEach, describe, expect, it, vi } from 'vitest'
import { setCsrfToken } from './apiClient'
import { automationService } from './automationService'

afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(null) })

describe('automation API client', () => {
  it('sends version and CSRF on updates and surfaces conflicts', async () => {
    setCsrfToken('token')
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) => new Response(JSON.stringify({ error: 'Changed elsewhere' }), { status: 409 }))
    vi.stubGlobal('fetch', fetcher)
    await expect(automationService.update('demo', 'abc-plumbing', 'rule-id', 7, {
      name: 'Cafe', enabled: true, priority: 1, payeeContains: 'Cafe', transactionKind: 'Expense', category: 'Meals', reviewPriority: 'High',
    })).rejects.toMatchObject({ status: 409, message: 'Changed elsewhere' })
    const [url, options] = fetcher.mock.calls[0]
    expect(url).toBe('/api/automation/demo/abc-plumbing/rules/rule-id')
    expect(new Headers(options.headers).get('x-csrf-token')).toBe('token')
    expect(JSON.parse(String(options.body)).expectedVersion).toBe(7)
  })

  it('rejects invalid and cross-client load results', async () => {
    const fetcher = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('/rules')
      ? { durable: false, rules: [{ source: 'demo', clientId: 'other', version: 1 }] }
      : { durable: false, activity: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    await expect(automationService.load('demo', 'abc-plumbing')).rejects.toThrow('invalid automation data')
  })

  it('rejects a mutation confirmation for a different client or version', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      durable: false, rule: { id: 'rule-id', source: 'demo', clientId: 'other', version: 8 },
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    await expect(automationService.toggle('demo', 'abc-plumbing', 'rule-id', 7, false)).rejects.toThrow('did not confirm')
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({
      durable: false, rule: { id: 'rule-id', source: 'demo', clientId: 'abc-plumbing', version: 7 },
    }), { status: 200 }))
    await expect(automationService.toggle('demo', 'abc-plumbing', 'rule-id', 7, false)).rejects.toThrow('did not confirm')
  })
})
