import session from 'express-session'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { ADDITIONAL_DEMO_CLIENT_IDS, getAdditionalDemoCompany } from '../shared/demoCompanyBooks.js'
import { createRecord, editRecord, reverseRecord, type DemoEntryInput } from '../shared/demoEntries.js'
import { makePaymentBook, reversePayment } from '../shared/demoPayments.js'
import { createApp, type QuickBooksGateway } from './app.js'
import type { AppConfig } from './config.js'
import type { AuthProvider } from './authProvider.js'
import { ownerFixture } from '../test-support/ownerFixture.js'
import { MemoryDemoEntryStore } from './demoEntryStore.js'
import { MemoryDemoPaymentStore } from './demoPaymentStore.js'

const now = '2026-08-20T12:00:00.000Z'
const green = 'green-leaf-landscaping'
const abc = 'abc-plumbing'
const base = '/api/transaction-registry/demo'
const input: DemoEntryInput = { accountId: 'chase-card', type: 'charge', date: '2026-08-08', payee: 'Home Depot', amountCents: 22420, categoryId: 'materials', memo: 'Pipe' }
const config: AppConfig = { production: false, appOrigin: 'http://localhost:5173', corsOrigins: new Set(['http://localhost:5173']), allowedEmails: new Set(['bookkeeper@example.com']), sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent', devBypassAuth: true }
const provider: AuthProvider = {
  beginLogin: async () => ({ url: 'https://idp.test/authorize?state=state-1', transaction: { state: 'state-1', nonce: 'n', codeVerifier: 'v' } }),
  completeLogin: async () => ({ issuer: 'https://idp.test', subject: 'idp|1', email: 'bookkeeper@example.com', emailVerified: true }),
}

function setup(bypass = true) {
  const entries = new MemoryDemoEntryStore()
  const payments = new MemoryDemoPaymentStore()
  const app = createApp({ config: { ...config, devBypassAuth: bypass }, quickbooks: {} as QuickBooksGateway,
    authProvider: provider, firmStore: ownerFixture('idp|1'), sessionStore: new session.MemoryStore(), demoEntryStore: entries, demoPaymentStore: payments })
  return { app, entries, payments }
}

describe('read-only demo transaction registry', () => {
  it('returns exact fixture identities and ownership, never exposing other clients', async () => {
    const { app } = setup()
    const fixture = getAdditionalDemoCompany(green)!.transactions[0]
    const agent = request.agent(app)
    const response = await agent.get(`${base}/${green}/${fixture.id}`)
    expect(response.status).toBe(200)
    expect(response.body.transaction).toEqual({ id: fixture.id, clientId: green, sourceType: 'demo-fixture',
      date: fixture.date, amountCents: fixture.amountCents, description: fixture.description,
      verificationStatus: 'verified-server-snapshot', lifecycle: 'active' })
    expect((await agent.get(`${base}/${abc}/${fixture.id}`)).status).toBe(404)
    expect((await agent.get(`${base}/${green}/does-not-exist`)).status).toBe(404)
    const list = await agent.get(`${base}/${green}`)
    expect(list.status).toBe(200)
    expect(list.body.transactions.every((item: { clientId: string }) => item.clientId === green)).toBe(true)
    expect(list.body.limitations.map((item: { sourceType: string }) => item.sourceType)).toContain('abc-browser-fixture')
    expect((await agent.get(`${base}/${abc}/txn-002`)).status).toBe(404)
    expect((await agent.get(`${base}/unknown`)).status).toBe(400)
    expect((await agent.get(`${base}/${abc}?sourceType=browser-edits`)).status).toBe(400)
    for (const clientId of ADDITIONAL_DEMO_CLIENT_IDS) {
      const sample = getAdditionalDemoCompany(clientId)!.transactions[0]
      const found = await agent.get(`${base}/${clientId}/${sample.id}`)
      expect(found.body.transaction).toMatchObject({ id: sample.id, clientId, date: sample.date, amountCents: sample.amountCents })
    }
  })

  it('fails closed when a backing store cannot be read', async () => {
    const { app, entries } = setup()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(entries, 'list').mockRejectedValue(new Error('Store unavailable'))
    try {
      const response = await request.agent(app).get(`${base}/${abc}`)
      expect(response.status).toBe(500)
      expect(response.body.error).toBe('Transaction registry could not be verified.')
      expect(log).toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('returns active manual revisions and payment originals and reversals from stores', async () => {
    const { app, entries, payments } = setup()
    const original = createRecord('manual-1', abc, input, 'Bookkeeper', now)
    expect(await entries.put(original, 0)).toBe(true)
    const edited = editRecord(original, { ...input, amountCents: 34567 }, 'Bookkeeper', now, 'correction')
    expect(await entries.put(edited, 1)).toBe(true)
    const book = makePaymentBook(null, 'invoice', 'invoice-1004', { date: '2026-08-25', amountCents: 10000, bankAccountId: 'chase-checking' }, 'Bookkeeper', now, 'payment-1', abc)
    expect(await payments.put(book, 0)).toBe(true)
    expect(await payments.put(reversePayment(book, 'payment-1', 'Bookkeeper', now, 'correction'), 1)).toBe(true)
    const agent = request.agent(app)
    expect((await agent.get(`${base}/${abc}/manual-1`)).status).toBe(404)
    expect((await agent.get(`${base}/${abc}/manual-1~2`)).body.transaction).toMatchObject({ id: 'manual-1~2', clientId: abc, sourceType: 'demo-manual-entry', amountCents: 34567, lifecycle: 'active' })
    expect((await agent.get(`${base}/${abc}/payment-1`)).body.transaction).toMatchObject({ sourceType: 'demo-payment', amountCents: 10000, lifecycle: 'reversed-original' })
    expect((await agent.get(`${base}/${abc}/payment-1-reversal`)).body.transaction).toMatchObject({ lifecycle: 'reversal' })
    expect((await agent.get(`${base}/${green}/payment-1`)).status).toBe(404)
    expect(await entries.put(reverseRecord(edited, 'Bookkeeper', now, 'correction'), 2)).toBe(true)
    expect((await agent.get(`${base}/${abc}/manual-1~2`)).status).toBe(404)
  })

  it('rejects duplicate IDs across sources and clients instead of merging them', async () => {
    const { app, entries, payments } = setup()
    const id = getAdditionalDemoCompany(green)!.transactions[0].id
    await entries.put(createRecord(id, abc, input, 'Bookkeeper', now), 0)
    const agent = request.agent(app)
    expect((await agent.get(`${base}/${green}/${id}`)).status).toBe(409)
    expect((await agent.get(`${base}/${abc}/${id}`)).status).toBe(409)
    const list = await agent.get(`${base}/${green}`)
    expect(list.body.conflicts).toContain(id)
    expect(list.body.transactions.some((item: { id: string }) => item.id === id)).toBe(false)
    const book = makePaymentBook(null, 'invoice', 'invoice-1004', { date: '2026-08-25', amountCents: 100, bankAccountId: 'chase-checking' }, 'Bookkeeper', now, 'same-id', abc)
    await payments.put(book, 0)
    await entries.put(createRecord('same-id', abc, input, 'Bookkeeper', now), 0)
    expect((await agent.get(`${base}/${abc}/same-id`)).status).toBe(409)
  })

  it('requires authentication and CSRF for unsafe methods, and does not expose QuickBooks through the bypass', async () => {
    const without = setup(false)
    expect((await request(without.app).get(`${base}/${abc}`)).status).toBe(401)
    const bypass = request.agent(setup().app)
    expect((await bypass.get(`${base}/${abc}`)).status).toBe(200)
    expect((await bypass.post(`${base}/${abc}`).send({})).status).toBe(403)
    expect((await bypass.get('/api/transaction-registry/quickbooks/quickbooks-sandbox')).status).toBe(401)
    expect((await bypass.get('/api/transaction-registry/browser/abc-plumbing')).status).toBe(400)
    const agent = request.agent(without.app)
    const login = await agent.get('/api/auth/login')
    await agent.get('/api/auth/callback').query({ state: new URL(login.headers.location).searchParams.get('state'), code: 'code' })
    const csrf = (await agent.get('/api/auth/session')).body.csrfToken
    expect((await agent.get('/api/transaction-registry/quickbooks/quickbooks-sandbox')).status).toBe(501)
    expect((await agent.post(`${base}/${abc}`).set('X-CSRF-Token', csrf).send({})).status).toBe(400)
  })
})
