import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadRequestQueue } from './clientRequestQueue'
import { buildClientRequestTasks, summarizeTasks } from './workQueue'
import { transactionFacts } from './monthEndData'
import { relevantTransactionStatus } from './clientPortal'

const clients = [{ id: 'abc', name: 'ABC' }, { id: 'smith', name: 'Smith' }]
const record = (id: string, clientId: string, status = 'Waiting for Client') => ({
  id, clientId, source: 'demo', version: 1, question: `Question for ${clientId}`,
  status, requestType: 'Transaction Question', priority: 'Medium',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
})
afterEach(() => vi.unstubAllGlobals())

describe('server request queue', () => {
  it('scopes and attributes requests, excludes completed items and updates task status', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const clientId = url.includes('/abc/') ? 'abc' : 'smith'
      return new Response(JSON.stringify({ durable: false, requests: clientId === 'abc'
        ? [record('a', 'abc', 'Client Responded'), record('done', 'abc', 'Completed')]
        : [record('b', 'smith')] }))
    }))
    const requests = await loadRequestQueue('demo', clients)
    const tasks = clients.flatMap((client) => buildClientRequestTasks(client, requests.filter((request) => request.clientId === client.id)))
    expect(summarizeTasks(tasks).clientQuestions).toBe(2)
    expect(tasks.map((task) => [task.requestId, task.client, task.status])).toEqual([
      ['a', 'ABC', 'Ready to review'], ['b', 'Smith', 'Waiting on client'],
    ])
  })

  it('rejects duplicate IDs, wrong ownership and partial server failures', async () => {
    const fetcher = vi.fn(async (url: string) => {
      const clientId = url.includes('/abc/') ? 'abc' : 'smith'
      return new Response(JSON.stringify({ durable: false, requests: [record('same', clientId)] }))
    })
    vi.stubGlobal('fetch', fetcher)
    await expect(loadRequestQueue('demo', clients)).rejects.toThrow('duplicate request IDs')
    fetcher.mockImplementation(async () => new Response(JSON.stringify({ durable: false, requests: [record('a', 'abc')] })))
    await expect(loadRequestQueue('demo', clients)).rejects.toThrow('did not confirm')
    fetcher.mockImplementation(async () => new Response(JSON.stringify({ error: 'Unavailable' }), { status: 503 }))
    await expect(loadRequestQueue('demo', clients)).rejects.toThrow('Unavailable')
  })

  it('uses server status and client scope for transaction and month-end facts', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const clientId = url.includes('/abc/') ? 'abc' : 'smith'
      return new Response(JSON.stringify({ durable: false, requests: [{
        ...record(clientId, clientId, clientId === 'abc' ? 'Client Responded' : 'Waiting for Client'),
        requestType: 'Missing Receipt', relatedTransactionId: 'txn-1',
        relatedTransaction: 'Vendor', relatedAmount: '$10.00',
      }] }))
    }))
    const requests = await loadRequestQueue('demo', clients)
    const transaction = { id: 'txn-1', date: 'Jan 1, 2026', payee: 'Vendor', description: '', amount: '$10.00', category: 'Materials', status: 'Categorized' as const }
    const abc = requests.filter((request) => request.clientId === 'abc')
    expect(relevantTransactionStatus(transaction, abc).status).toBe('Needs Receipt')
    expect(transactionFacts({ year: 2026, month: 1 }, [transaction], abc).facts.openClientRequests).toBe(1)
    const completed = abc.map((request) => ({ ...request, status: 'Completed' as const }))
    expect(relevantTransactionStatus(transaction, completed).status).toBe('Categorized')
    expect(transactionFacts({ year: 2026, month: 1 }, [transaction], completed).facts.openClientRequests).toBe(0)
    expect(transactionFacts({ year: 2026, month: 1 }, [transaction], requests.filter((request) => request.clientId === 'missing')).facts.openClientRequests).toBe(0)
  })
})
