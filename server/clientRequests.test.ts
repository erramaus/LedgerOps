import session from 'express-session'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createApp, type QuickBooksGateway } from './app.js'
import type { AppConfig } from './config.js'
import type { AuthProvider } from './authProvider.js'
import { ownerFixture } from '../test-support/ownerFixture.js'
import { MemoryClientRequestStore, type RequestInput } from './clientRequestStore.js'
import { validateClientRequest } from './clientRequests.js'

const config: AppConfig = {
  production: false, appOrigin: 'http://localhost:5173', corsOrigins: new Set(['http://localhost:5173']),
  allowedEmails: new Set(), sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent', devBypassAuth: true,
}
const input: RequestInput = { requestType: 'Missing Receipt', question: 'Please send the receipt.', priority: 'High', requestedDocumentType: 'Receipt' }
const root = '/api/client-requests/demo/abc-plumbing/requests'
const app = (bypass = true) => createApp({ config: { ...config, devBypassAuth: bypass }, quickbooks: {} as QuickBooksGateway, sessionStore: new session.MemoryStore(), clientRequestStore: new MemoryClientRequestStore() })

describe('client request validation', () => {
  it('accepts supported fields without trusting server-owned fields', () => {
    expect(validateClientRequest({ ...input, id: 'spoof', clientId: 'other' })).toEqual(expect.objectContaining(input))
    expect(validateClientRequest({ ...input, question: '  ' })).toBeNull()
    expect(validateClientRequest({ ...input, dueDate: '2026-02-30' })).toBeNull()
    expect(validateClientRequest({ ...input, requestedDocumentType: 'Unknown' })).toBeNull()
  })
})

describe('client request API', () => {
  it('requires authentication, CSRF, a known client and real QuickBooks authentication', async () => {
    expect((await request(app(false)).get(root)).status).toBe(401)
    const agent = request.agent(app())
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    expect((await agent.post(root).send({ ...input, status: 'Draft' })).status).toBe(403)
    expect((await agent.get('/api/client-requests/demo/unknown/requests')).status).toBe(400)
    expect((await agent.get('/api/client-requests/quickbooks/quickbooks-sandbox/requests')).status).toBe(401)
    expect((await agent.post('/api/client-requests/quickbooks/quickbooks-sandbox/requests').set('X-CSRF-Token', token).send(input)).status).toBe(401)
  })
  it('records an explicit lifecycle, scopes data, and rejects stale writes', async () => {
    const agent = request.agent(app())
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    const created = await agent.post(root).set('X-CSRF-Token', token).send({ ...input, requestType: 'Transaction Question', requestedDocumentType: undefined, status: 'Draft', actor: 'spoof' })
    expect(created.status).toBe(201)
    expect(created.body.messages).toEqual([])
    expect(created.body.documents).toEqual([])
    const id = created.body.request.id
    const base = `${root}/${id}`
    const sent = await agent.patch(`${base}/status`).set('X-CSRF-Token', token).send({ status: 'Waiting for Client', expectedVersion: 1 })
    expect(sent.body.request).toMatchObject({ version: 2, status: 'Waiting for Client' })
    const stale = await agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 1, sender: 'Simulated Client', message: 'Attached.' })
    expect(stale.status).toBe(409)
    const response = await agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 2, sender: 'Simulated Client', message: 'Attached.' })
    expect(response.body.request).toMatchObject({ version: 3, status: 'Client Responded' })
    expect(response.body.messages[0]).toMatchObject({ sender: 'Simulated Client', message: 'Attached.', actor: 'Local development bypass' })
    const document = await agent.post(`${base}/documents`).set('X-CSRF-Token', token).send({ expectedVersion: 3, name: 'Receipt fixture', type: 'Receipt', fixtureId: 'demo-receipt' })
    expect(document.body.request.version).toBe(4)
    expect(document.body.documents[0]).toMatchObject({ name: 'Receipt fixture', type: 'Receipt', fixtureId: 'demo-receipt' })
    const documentId = document.body.documents[0].id
    const other = await agent.post(root).set('X-CSRF-Token', token).send({ ...input, status: 'Draft' })
    const otherBase = `${root}/${other.body.request.id}`
    expect((await agent.post(`${otherBase}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 1, sender: 'Bookkeeper', message: 'Wrong request.', documentIds: [documentId] })).status).toBe(409)
    expect((await agent.get(otherBase)).body.request.version).toBe(1)
    const review = await agent.put(`${base}/documents/${documentId}`).set('X-CSRF-Token', token).send({ expectedVersion: 4, name: 'Receipt fixture', type: 'Receipt', reviewStatus: 'Approved', matchStatus: 'Unmatched' })
    expect(review.body.documents[0]).toMatchObject({ reviewStatus: 'Approved', matchStatus: 'Unmatched', requestVersion: 5 })
    expect(review.body.activity[3].detail.document.fixtureId).toBe('demo-receipt')
    expect((await agent.put(`${base}/documents/${documentId}`).set('X-CSRF-Token', token).send({ expectedVersion: 4, name: 'Receipt fixture', type: 'Receipt' })).status).toBe(409)
    const linked = await agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ expectedVersion: 5, sender: 'Bookkeeper', message: 'Reviewed.', documentIds: [documentId] })
    expect(linked.body.messages[1].documentIds).toEqual([documentId])
    const completed = await agent.patch(`${base}/status`).set('X-CSRF-Token', token).send({ status: 'Completed', expectedVersion: 6 })
    expect(completed.body.activity.map((item: { kind: string }) => item.kind)).toEqual(['created', 'status-changed', 'message-added', 'document-added', 'document-updated', 'message-added', 'status-changed'])
    expect((await agent.get(`/api/client-requests/demo/green-leaf-landscaping/requests/${id}`)).status).toBe(404)
    expect((await agent.patch(`/api/client-requests/demo/green-leaf-landscaping/requests/${id}/status`).set('X-CSRF-Token', token).send({ status: 'Completed', expectedVersion: 5 })).status).toBe(409)
    expect((await agent.get('/api/client-requests/demo/green-leaf-landscaping/requests')).body.requests).toEqual([])
  })
  it('rejects forged matches and blocks receipt completion even if legacy metadata claims a match', async () => {
    const store = new MemoryClientRequestStore()
    const server = createApp({ config, quickbooks: {} as QuickBooksGateway, sessionStore: new session.MemoryStore(), clientRequestStore: store })
    const agent = request.agent(server)
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    const scope = { source: 'demo' as const, clientId: 'abc-plumbing' }
    const created = await store.create(scope, { ...input, relatedTransactionId: 'txn-002' }, 'Waiting for Client', {})
    const base = `${root}/${created.request.id}`
    const forged = { name: 'Receipt', type: 'Receipt', matchStatus: 'Matched', matchedTransactionId: 'txn-002' }
    expect((await agent.post(`${base}/documents`).set('X-CSRF-Token', token).send({ ...forged, expectedVersion: 1 })).status).toBe(400)
    const standaloneRoot = '/api/client-requests/demo/abc-plumbing/documents'
    expect((await agent.post(standaloneRoot).set('X-CSRF-Token', token).send(forged)).status).toBe(400)
    const standalone = await agent.post(standaloneRoot).set('X-CSRF-Token', token).send({ name: 'Receipt', type: 'Receipt' })
    expect((await agent.put(`${standaloneRoot}/${standalone.body.document.id}`).set('X-CSRF-Token', token).send({ ...forged, expectedVersion: 1 })).status).toBe(400)
    const legacy = await store.change(scope, created.request.id, 1, { kind: 'document-added', document: { ...forged, type: 'Receipt', matchStatus: 'Matched' } }, {})
    const documentId = legacy!.documents[0].id
    expect((await agent.put(`${base}/documents/${documentId}`).set('X-CSRF-Token', token).send({ ...forged, expectedVersion: 2 })).status).toBe(400)
    const completion = await agent.patch(`${base}/status`).set('X-CSRF-Token', token).send({ status: 'Completed', expectedVersion: 2 })
    expect(completion.status).toBe(409)
    expect(completion.body.error).toContain('verified receipt matching')
    const unchanged = await store.get(scope, created.request.id)
    expect(unchanged?.request).toMatchObject({ status: 'Waiting for Client', version: 2 })
    expect(unchanged?.activity).toHaveLength(2)
    expect((await agent.patch(`/api/client-requests/demo/green-leaf-landscaping/requests/${created.request.id}/status`).set('X-CSRF-Token', token).send({ status: 'Completed', expectedVersion: 2 })).status).toBe(409)
    const other = await store.create(scope, { requestType: 'Custom Question', requestedDocumentType: 'Receipt', question: 'Receipt requested', priority: 'High' }, 'Waiting for Client', {})
    expect((await agent.patch(`${root}/${other.request.id}/status`).set('X-CSRF-Token', token).send({ status: 'Completed', expectedVersion: 1 })).status).toBe(409)
  })
  it('rejects invalid requests, fabricated response statuses and bad metadata', async () => {
    const agent = request.agent(app())
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    expect((await agent.post(root).set('X-CSRF-Token', token).send({ ...input, status: 'Client Responded' })).status).toBe(400)
    expect((await agent.post(root).set('X-CSRF-Token', token).send({ ...input, status: 'Draft', quickBooksId: '1' })).status).toBe(400)
    const created = await agent.post(root).set('X-CSRF-Token', token).send({ ...input, status: 'Draft' })
    const base = `${root}/${created.body.request.id}`
    expect((await agent.patch(`${base}/status`).set('X-CSRF-Token', token).send({ status: 'Client Responded', expectedVersion: 1 })).status).toBe(400)
    expect((await agent.post(`${base}/messages`).set('X-CSRF-Token', token).send({ sender: 'Client', message: 'Claimed real response', expectedVersion: 1 })).status).toBe(400)
    expect((await agent.post(`${base}/documents`).set('X-CSRF-Token', token).send({ name: '', type: 'Receipt', expectedVersion: 1 })).status).toBe(400)
    expect((await agent.post(`${base}/documents`).set('X-CSRF-Token', token).send({ name: 'Receipt', type: 'Receipt', content: 'not-an-upload', expectedVersion: 1 })).status).toBe(400)
    expect((await agent.get(base)).body.request.version).toBe(1)
  })
  it('stores and versions standalone document metadata with scoped history', async () => {
    const agent = request.agent(app())
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    const base = '/api/client-requests/demo/abc-plumbing/documents'
    const created = await agent.post(base).set('X-CSRF-Token', token).send({ name: 'Statement', type: 'Bank Statement', reviewStatus: 'Pending Review' })
    expect(created.status).toBe(201)
    const id = created.body.document.id
    const updated = await agent.put(`${base}/${id}`).set('X-CSRF-Token', token).send({ name: 'Statement', type: 'Bank Statement', reviewStatus: 'Approved', expectedVersion: 1 })
    expect(updated.body.document).toMatchObject({ version: 2, reviewStatus: 'Approved' })
    expect((await agent.put(`${base}/${id}`).set('X-CSRF-Token', token).send({ name: 'Statement', type: 'Bank Statement', expectedVersion: 1 })).status).toBe(409)
    expect((await agent.get(`${base}/${id}/activity`)).body.activity.map((item: { documentVersion: number }) => item.documentVersion)).toEqual([1, 2])
    expect((await agent.get('/api/client-requests/demo/green-leaf-landscaping/documents')).body.documents).toEqual([])
    expect((await agent.get(`/api/client-requests/demo/green-leaf-landscaping/documents/${id}/activity`)).status).toBe(404)
  })
  it('permits a real authenticated session to record a QuickBooks response without creating a public endpoint', async () => {
    const authProvider: AuthProvider = {
      beginLogin: async () => ({ url: 'https://identity.example/authorize?state=state', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
      completeLogin: async () => ({ issuer: 'https://idp.test', subject: 'oidc|user', email: 'user@example.com', emailVerified: true }),
    }
    const agent = request.agent(createApp({
      config: { ...config, devBypassAuth: false, allowedEmails: new Set(['user@example.com']) }, quickbooks: {} as QuickBooksGateway,
      authProvider, firmStore: ownerFixture('oidc|user'), sessionStore: new session.MemoryStore(), clientRequestStore: new MemoryClientRequestStore(),
    }))
    await agent.get('/api/auth/login')
    await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    const qb = '/api/client-requests/quickbooks/quickbooks-sandbox/requests'
    const created = await agent.post(qb).set('X-CSRF-Token', token).send({ ...input, status: 'Sent', quickBooksId: '42', transactionType: 'Purchase' })
    expect(created.status).toBe(201)
    const base = `${qb}/${created.body.request.id}/messages`
    expect((await agent.post(base).set('X-CSRF-Token', token).send({ expectedVersion: 1, sender: 'Simulated Client', message: 'Not a real reply' })).status).toBe(400)
    const recorded = await agent.post(base).set('X-CSRF-Token', token).send({ expectedVersion: 1, sender: 'Recorded Client', message: 'Client replied by phone.', responseCategory: 'Meals' })
    expect(recorded.body.messages[0]).toMatchObject({ sender: 'Recorded Client', actorId: 'oidc|user' })
    expect(recorded.body.request.responseCategory).toBe('Meals')
  })
})
