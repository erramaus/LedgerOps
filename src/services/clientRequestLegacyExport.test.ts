import { describe, expect, it } from 'vitest'
import { serializeLegacyClientRequests } from './clientRequestLegacyExport'
import type { ClientRequest } from './bookkeepingTypes'

describe('client request session export', () => {
  it('labels and preserves local request, document and activity data without importing it', () => {
    const requests: ClientRequest[] = [{
      id: 'legacy', client: 'ABC Plumbing', clientId: 'abc-plumbing', requestType: 'Custom Question',
      dateCreated: '2026-11-30', question: 'Where is the receipt?', status: 'Draft',
    }]
    const before = structuredClone(requests)
    expect(JSON.parse(serializeLegacyClientRequests(requests, [], []))).toMatchObject({
      format: 'ledgerops-legacy-client-requests-session', version: 1, requests: before, documents: [], activity: [],
    })
    expect(requests).toEqual(before)
  })
})
