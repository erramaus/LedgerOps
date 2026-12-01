import session from 'express-session'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { DEMO_CLIENT_ID } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS } from '../shared/demoCompanyBooks.js'
import { seededRulesFor } from '../src/services/automationRules.js'
import { createApp, type QuickBooksGateway } from './app.js'
import type { AuthProvider } from './authProvider.js'
import { ownerFixture } from '../test-support/ownerFixture.js'
import type { AppConfig } from './config.js'
import { MemoryAutomationRuleStore, type AutomationRuleInput } from './automationRuleStore.js'
import { validateAutomationRuleInput } from './automationRules.js'

const origin = 'http://localhost:5173'
const input: AutomationRuleInput = {
  name: 'Cafe', enabled: true, priority: 1, payeeContains: 'Cafe',
  transactionKind: 'Expense', category: 'Meals', reviewPriority: 'High',
}
const config: AppConfig = {
  production: false, appOrigin: origin, corsOrigins: new Set([origin]), allowedEmails: new Set(),
  sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent', devBypassAuth: true,
}

describe('automation rule validation', () => {
  it('accepts a valid rule and ignores server-controlled fields', () => {
    expect(validateAutomationRuleInput({ ...input, id: 'spoof', clientId: 'spoof' })).toEqual(input)
  })
  it.each([
    null, {}, { ...input, name: '' }, { ...input, priority: 0 }, { ...input, enabled: 'true' },
    { ...input, payeeContains: undefined, transactionKind: 'Any' }, { ...input, payeeContains: '!!!' },
    { ...input, minAmountCents: -1 }, { ...input, minAmountCents: 20, maxAmountCents: 10 },
    { ...input, category: '' }, { ...input, reviewPriority: 'Other' }, { ...input, memo: 'x'.repeat(1001) },
  ])('rejects invalid rule %#', (invalid) => {
    expect(validateAutomationRuleInput(invalid)).toBeNull()
  })
})

describe('automation rule memory store', () => {
  it('seeds each demo client once and never recreates a deleted starter rule', async () => {
    const store = new MemoryAutomationRuleStore()
    const scope = { source: 'demo' as const, clientId: DEMO_CLIENT_ID }
    const seeded = await store.list(scope)
    expect(seeded).toHaveLength(3)
    expect(await store.list({ source: 'demo', clientId: ADDITIONAL_DEMO_CLIENT_IDS[0] })).toHaveLength(3)
    await store.change(scope, seeded[0].id, seeded[0].version, { kind: 'delete' }, {})
    await store.seedDemo()
    expect(await store.list(scope)).toHaveLength(2)
    expect((await store.history(scope)).filter((event) => event.ruleId === seeded[0].id).map((event) => event.kind)).toEqual(['rule-deleted', 'rule-created'])
  })
  it('keeps starter rule suggestions consistent with the existing demo editor', async () => {
    const store = new MemoryAutomationRuleStore()
    for (const clientId of [DEMO_CLIENT_ID, ...ADDITIONAL_DEMO_CLIENT_IDS]) {
      const current = await store.list({ source: 'demo', clientId })
      const prior = seededRulesFor('demo', clientId)
      expect(current.map(({ name, category, priority, reviewPriority, payeeContains, descriptionContains, minAmountCents, maxAmountCents, memo }) =>
        ({ name, category, priority, reviewPriority, payeeContains, descriptionContains, minAmountCents, maxAmountCents, memo })))
        .toEqual(prior.sort((a, b) => a.priority - b.priority).map(({ name, category, priority, reviewPriority, payeeContains, descriptionContains, minAmountCents, maxAmountCents, memo }) =>
          ({ name, category, priority, reviewPriority, payeeContains, descriptionContains, minAmountCents, maxAmountCents, memo })))
    }
  })
  it('rejects stale changes and cross-client access while preserving history', async () => {
    const store = new MemoryAutomationRuleStore()
    const scope = { source: 'demo' as const, clientId: DEMO_CLIENT_ID }
    const rule = await store.create(scope, input, { actorId: 'subject' })
    const [first, second] = await Promise.all([
      store.change(scope, rule.id, 1, { kind: 'enable', enabled: false }, {}),
      store.change(scope, rule.id, 1, { kind: 'delete' }, {}),
    ])
    expect([first, second].filter(Boolean)).toHaveLength(1)
    expect(await store.change({ source: 'demo', clientId: ADDITIONAL_DEMO_CLIENT_IDS[0] }, rule.id, 2, { kind: 'delete' }, {})).toBeNull()
    const events = (await store.history(scope)).filter((event) => event.ruleId === rule.id)
    expect(events.map((event) => event.version)).toEqual([2, 1])
    expect(events[1].snapshot?.enabled).toBe(true)
    expect(events[1].actorId).toBe('subject')
  })
})

describe('automation API', () => {
  const build = (appConfig = config) => {
    const automationRuleStore = new MemoryAutomationRuleStore()
    const app = createApp({ config: appConfig, quickbooks: {} as QuickBooksGateway, sessionStore: new session.MemoryStore(), automationRuleStore })
    return { app, automationRuleStore }
  }
  it('requires authentication, CSRF, a known client and preserves QuickBooks authentication', async () => {
    const anonymous = request.agent(build({ ...config, devBypassAuth: false }).app)
    expect((await anonymous.get(`/api/automation/demo/${DEMO_CLIENT_ID}/rules`)).status).toBe(401)
    const agent = request.agent(build().app)
    const sessionResponse = await agent.get('/api/auth/session')
    const base = `/api/automation/demo/${DEMO_CLIENT_ID}/rules`
    expect((await agent.post(base).send(input)).status).toBe(403)
    expect((await agent.post('/api/automation/demo/unknown/rules').set('X-CSRF-Token', sessionResponse.body.csrfToken).send(input)).status).toBe(400)
    expect((await agent.get('/api/automation/quickbooks/quickbooks-sandbox/rules')).status).toBe(401)
    expect((await agent.post('/api/automation/quickbooks/quickbooks-sandbox/rules').set('X-CSRF-Token', sessionResponse.body.csrfToken).send(input)).status).toBe(401)
  })
  it('creates, updates, toggles and deletes with version checks and scoped server history', async () => {
    const { app } = build()
    const agent = request.agent(app)
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    const root = `/api/automation/demo/${DEMO_CLIENT_ID}`
    const created = await agent.post(`${root}/rules`).set('X-CSRF-Token', token).send({ ...input, actor: 'spoofed' })
    expect(created.status).toBe(201)
    const rule = created.body.rule
    expect(rule).toMatchObject({ version: 1, source: 'demo', clientId: DEMO_CLIENT_ID })
    const updated = await agent.put(`${root}/rules/${rule.id}`).set('X-CSRF-Token', token).send({ ...input, name: 'Changed', expectedVersion: 1 })
    expect(updated.body.rule).toMatchObject({ version: 2, name: 'Changed' })
    expect((await agent.patch(`${root}/rules/${rule.id}/enabled`).set('X-CSRF-Token', token).send({ enabled: false, expectedVersion: 1 })).status).toBe(409)
    expect((await agent.patch(`${root}/rules/${rule.id}/enabled`).set('X-CSRF-Token', token).send({ enabled: false, expectedVersion: 2 })).body.rule.version).toBe(3)
    expect((await agent.delete(`${root}/rules/${rule.id}`).set('X-CSRF-Token', token).send({ expectedVersion: 3 })).body.rule.version).toBe(4)
    expect((await agent.delete(`${root}/rules/${rule.id}`).set('X-CSRF-Token', token).send({ expectedVersion: 3 })).status).toBe(409)
    const history = (await agent.get(`${root}/activity`)).body.activity.filter((event: { ruleId: string }) => event.ruleId === rule.id)
    expect(history.map((event: { kind: string }) => event.kind)).toEqual(['rule-deleted', 'rule-disabled', 'rule-updated', 'rule-created'])
    expect(history[0].actor).toBe('Local development bypass')
    expect((await agent.get(`/api/automation/demo/${ADDITIONAL_DEMO_CLIENT_IDS[0]}/activity`)).body.activity.some((event: { ruleId: string }) => event.ruleId === rule.id)).toBe(false)
  })
  it('requires a real session for QuickBooks and attributes activity to the authenticated user', async () => {
    const authProvider: AuthProvider = {
      beginLogin: async () => ({ url: 'https://identity.example/authorize?state=state', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
      completeLogin: async () => ({ issuer: 'https://idp.test', subject: 'oidc|user', email: 'user@example.com', emailVerified: true }),
    }
    const app = createApp({
      config: { ...config, devBypassAuth: false, allowedEmails: new Set(['user@example.com']) },
      quickbooks: {} as QuickBooksGateway, authProvider, firmStore: ownerFixture('oidc|user'), sessionStore: new session.MemoryStore(),
    })
    const agent = request.agent(app)
    await agent.get('/api/auth/login')
    await agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    const root = '/api/automation/quickbooks/quickbooks-sandbox'
    const created = await agent.post(`${root}/rules`).set('X-CSRF-Token', token).send({ ...input, actorId: 'spoof' })
    expect(created.status).toBe(201)
    expect(created.body.rule.source).toBe('quickbooks')
    expect((await agent.get(`${root}/activity`)).body.activity[0]).toMatchObject({ actorId: 'oidc|user', actor: 'user@example.com' })
    expect((await agent.get(`/api/automation/demo/${DEMO_CLIENT_ID}/rules`)).body.rules.some((rule: { id: string }) => rule.id === created.body.rule.id)).toBe(false)
  })
  it('records and deduplicates scoped suggestion and reminder activity without trusting actor fields', async () => {
    const agent = request.agent(build().app)
    const token = (await agent.get('/api/auth/session')).body.csrfToken
    const root = `/api/automation/demo/${DEMO_CLIENT_ID}`
    const event = { kind: 'suggestion-generated', summary: 'Suggested a category', referenceId: 'transaction:rule', actor: 'spoof' }
    const first = await agent.post(`${root}/activity`).set('X-CSRF-Token', token).send(event)
    const second = await agent.post(`${root}/activity`).set('X-CSRF-Token', token).send(event)
    expect(first.status).toBe(201)
    expect(second.body.activity.id).toBe(first.body.activity.id)
    expect(first.body.activity.actor).toBe('Local development bypass')
    expect((await agent.post(`${root}/activity`).set('X-CSRF-Token', token).send({ ...event, kind: 'rule-created' })).status).toBe(400)
    expect((await agent.get(`${root}/activity`)).body.activity.filter((item: { referenceId?: string }) => item.referenceId === event.referenceId)).toHaveLength(1)
  })
})
