import { describe, expect, it } from 'vitest'
import { MemoryClientRequestStore } from '../../server/clientRequestStore'
import { documentViewData, requestViewData } from './clientRequestViewData'

describe('server client request display mapping', () => {
  it('keeps empty messages empty and displays only explicitly recorded responses', async () => {
    const store = new MemoryClientRequestStore()
    const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
    const created = await store.create(scope, {
      requestType: 'Transaction Question', question: 'What was this?', priority: 'High', relatedTransactionId: 'txn-1',
    }, 'Draft', {})
    const initial = requestViewData(created, 'ABC Plumbing')
    expect(initial.messages).toEqual([])
    expect(initial.answer).toBeUndefined()
    expect(initial.relatedTransactionId).toBe('txn-1')
    const response = await store.change(scope, created.request.id, 1, {
      kind: 'message-added', sender: 'Simulated Client', message: 'A simulated reply',
    }, {})
    expect(response).not.toBeNull()
    const mapped = requestViewData(response!, 'ABC Plumbing')
    expect(mapped.answer).toBe('A simulated reply')
    expect(mapped.messages?.[0]).toMatchObject({ sender: 'Client', senderLabel: 'Simulated Client', message: 'A simulated reply' })
    expect(mapped.clientId).toBe(scope.clientId)
  })

  it('maps metadata without inventing a document date or a linked request', async () => {
    const store = new MemoryClientRequestStore()
    const scope = { source: 'demo' as const, clientId: 'smith-construction' }
    const saved = await store.saveDocument(scope, { name: 'Statement', type: 'Bank Statement' }, {})
    expect(saved).not.toBeNull()
    const mapped = documentViewData(saved!, 'Smith Construction')
    expect(mapped).toMatchObject({ clientId: scope.clientId, name: 'Statement', date: '', reviewStatusRecorded: false })
    expect(mapped.requestId).toBeUndefined()
  })
})
