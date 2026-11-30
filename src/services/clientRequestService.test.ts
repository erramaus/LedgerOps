import { afterEach, describe, expect, it, vi } from 'vitest'
import { setCsrfToken } from './apiClient'
import { clientRequestService } from './clientRequestService'

const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
const record = { id: 'request-1', ...scope, version: 2, question: 'Receipt?', status: 'Waiting for Client',
  requestType: 'Missing Receipt', priority: 'High', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(null) })

describe('client request service', () => {
  it('sends CSRF and the expected version and waits for a scoped confirmation', async () => {
    setCsrfToken('csrf-test')
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({
      durable: false, request: record, messages: [], documents: [], activity: [],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    const result = await clientRequestService.setStatus(scope, 'request-1', 1, 'Waiting for Client')
    expect(result.request.version).toBe(2)
    const [url, options] = fetcher.mock.calls[0]
    expect(url).toBe('/api/client-requests/demo/abc-plumbing/requests/request-1/status')
    expect(new Headers(options.headers).get('x-csrf-token')).toBe('csrf-test')
    expect(JSON.parse(String(options.body))).toEqual({ expectedVersion: 1, status: 'Waiting for Client' })
  })

  it('surfaces stale-write errors instead of claiming success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Changed elsewhere' }), { status: 409 })))
    await expect(clientRequestService.addMessage(scope, 'request-1', 1, { sender: 'Simulated Client', message: 'Hello' }))
      .rejects.toMatchObject({ status: 409, message: 'Changed elsewhere' })
  })

  it('rejects confirmations from a different client, wrong version or wrong request', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      durable: false, request: { ...record, clientId: 'green-leaf-landscaping' }, messages: [], documents: [], activity: [],
    })))
    vi.stubGlobal('fetch', fetcher)
    await expect(clientRequestService.setStatus(scope, 'request-1', 1, 'Completed')).rejects.toThrow('did not confirm')
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ durable: false, request: record, messages: [], documents: [], activity: [] })))
    await expect(clientRequestService.setStatus(scope, 'request-1', 2, 'Completed')).rejects.toThrow('did not confirm')
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({
      durable: false, request: record, messages: [{ ...scope, id: 'message', requestId: 'other' }], documents: [], activity: [],
    })))
    await expect(clientRequestService.setStatus(scope, 'request-1', 1, 'Completed')).rejects.toThrow('invalid client request details')
  })

  it('rejects malformed responses and cross-client document listings', async () => {
    const fetcher = vi.fn(async () => new Response('not json'))
    vi.stubGlobal('fetch', fetcher)
    await expect(clientRequestService.list(scope)).rejects.toThrow('invalid response')
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({
      durable: false, documents: [{ ...scope, clientId: 'other', id: 'doc', version: 1, name: 'Receipt', type: 'Receipt' }],
    })))
    await expect(clientRequestService.listDocuments(scope)).rejects.toThrow('did not confirm')
  })

  it('rejects malformed request fields and message details instead of displaying them', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      durable: false, requests: [{ ...record, relatedTransaction: { invalid: true } }],
    })))
    vi.stubGlobal('fetch', fetcher)
    await expect(clientRequestService.list(scope)).rejects.toThrow('did not confirm')
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({
      durable: false, request: record, messages: [{ ...scope, id: 'm', requestId: 'request-1', requestVersion: 1,
        sender: 'Simulated Client', message: 'Test', createdAt: '2026-01-01T00:00:00Z', documentIds: [null] }],
      documents: [], activity: [],
    })))
    await expect(clientRequestService.get(scope, 'request-1')).rejects.toThrow('invalid client request details')
  })

  it('rejects a successful status response that did not apply the requested status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      durable: false, request: record, messages: [], documents: [], activity: [],
    }))))
    await expect(clientRequestService.setStatus(scope, 'request-1', 1, 'Completed'))
      .rejects.toThrow('did not confirm the requested status')
  })

  it('confirms the saved message, version, status and response category', async () => {
    const message = { ...scope, id: 'message-1', requestId: 'request-1', requestVersion: 2, createdAt: '2026-01-01T00:00:00Z',
      sender: 'Simulated Client', message: 'Materials', documentIds: [] }
    const reply = { durable: false, request: { ...record, status: 'Client Responded', responseCategory: 'Materials' },
      messages: [message], documents: [], activity: [] }
    const fetcher = vi.fn(async () => new Response(JSON.stringify(reply)))
    vi.stubGlobal('fetch', fetcher)
    const input = { sender: 'Simulated Client' as const, message: ' Materials ', responseCategory: 'Materials' }
    await expect(clientRequestService.addMessage(scope, 'request-1', 1, input)).resolves.toMatchObject({ request: { version: 2 } })
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ ...reply, messages: [{ ...message, message: 'Other' }] })))
    await expect(clientRequestService.addMessage(scope, 'request-1', 1, input)).rejects.toThrow('did not confirm the requested message')
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ ...reply, request: { ...reply.request, status: 'Waiting for Client' } })))
    await expect(clientRequestService.addMessage(scope, 'request-1', 1, input)).rejects.toThrow('did not confirm the requested message')
  })

  it('rejects a created request if its saved fields or status differ from the input', async () => {
    const input = { requestType: 'Custom Question' as const, question: ' Please respond ', priority: 'Medium' as const, relatedTransactionId: 'txn-1' }
    const created = { ...record, ...input, question: 'Please respond', version: 1, status: 'Draft' }
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      durable: false, request: created, messages: [], documents: [], activity: [],
    })))
    vi.stubGlobal('fetch', fetcher)
    await expect(clientRequestService.create(scope, input, 'Draft')).resolves.toMatchObject({ request: { version: 1 } })
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({
      durable: false, request: { ...created, relatedTransactionId: 'txn-2' }, messages: [], documents: [], activity: [],
    })))
    await expect(clientRequestService.create(scope, input, 'Draft')).rejects.toThrow('did not confirm')
  })
})
