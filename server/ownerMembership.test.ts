import session from 'express-session'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp, type QuickBooksGateway } from './app.js'
import type { Identity } from './authProvider.js'
import { MemoryFirmStore } from './firmStore.js'
import { resolveOwnerMembership } from './ownerMembership.js'

const issuer = 'https://idp.example'
const origin = 'http://localhost:5173'
const baseIdentity: Identity = { issuer, subject: 'owner', email: 'owner@example.com', emailVerified: true }

async function setup() {
  const firmStore = new MemoryFirmStore()
  const firm = await firmStore.createFirm('Firm')
  const user = await firmStore.createUser(issuer, baseIdentity.subject)
  await firmStore.addFirmMember(firm.id, user.id, 'owner')
  let identity = { ...baseIdentity }
  const provider = {
    beginLogin: async () => ({ url: 'https://idp.example/authorize', transaction: { state: 'state', nonce: 'nonce', codeVerifier: 'verifier' } }),
    completeLogin: async () => identity,
  }
  const company = vi.fn(async () => ({ CompanyName: 'Test' }))
  const app = createApp({
    config: { production: false, appOrigin: origin, corsOrigins: new Set([origin]), allowedEmails: new Set([baseIdentity.email]), sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent' },
    quickbooks: { getCompanyInfo: company } as unknown as QuickBooksGateway,
    authProvider: provider, firmStore, sessionStore: new session.MemoryStore(),
  })
  const agent = request.agent(app)
  const login = async () => {
    await agent.get('/api/auth/login')
    return agent.get('/api/auth/callback').query({ state: 'state', code: 'code' })
  }
  return { firmStore, firm, user, agent, login, company, setIdentity: (value: Identity) => { identity = value } }
}

describe('owner identity and sessions', () => {
  it('resolves a provisioned issuer and subject, never another issuer', async () => {
    const h = await setup()
    expect(await resolveOwnerMembership(h.firmStore, baseIdentity)).toMatchObject({ firmId: h.firm.id, userId: h.user.id, role: 'owner' })
    expect(await resolveOwnerMembership(h.firmStore, { issuer: 'https://other.example', subject: 'owner' })).toBeNull()
    expect((await h.login()).headers.location).toBe(`${origin}/`)
    const sessionResponse = await h.agent.get('/api/auth/session')
    expect(sessionResponse.body).toMatchObject({ authenticated: true, user: { sub: 'owner' } })
    expect(sessionResponse.body.user).not.toHaveProperty('issuer')
    expect((await h.agent.get('/api/quickbooks/company')).status).toBe(200)
    expect((await h.agent.post('/api/quickbooks/connect')).status).toBe(403)
  })

  it('rejects unknown, invalid and non-owner identities despite verified allowlisted email', async () => {
    const h = await setup()
    for (const identity of [
      { ...baseIdentity, subject: 'unknown' },
      { ...baseIdentity, issuer: 'https://other.example' },
      { ...baseIdentity, subject: '' },
      { ...baseIdentity, issuer: ' ' },
      { ...baseIdentity, issuer: 'not-an-issuer' },
      { ...baseIdentity, issuer: 'http://remote.example' },
      { ...baseIdentity, subject: 'bad\u0000subject' },
    ]) {
      h.setIdentity(identity)
      expect((await h.login()).headers.location).toMatch(/auth_error=/)
      expect((await h.agent.get('/api/auth/session')).body.authenticated).toBe(false)
    }
    const bookkeeper = await h.firmStore.createUser(issuer, 'bookkeeper')
    await h.firmStore.addFirmMember(h.firm.id, bookkeeper.id, 'bookkeeper')
    h.setIdentity({ ...baseIdentity, subject: 'bookkeeper' })
    expect((await h.login()).headers.location).toContain('not_authorized')
    await h.firmStore.createUser(issuer, 'unassigned')
    h.setIdentity({ ...baseIdentity, subject: 'unassigned' })
    expect((await h.login()).headers.location).toContain('not_authorized')
    expect(h.company).not.toHaveBeenCalled()
  })

  it('rejects revoked or missing membership and rechecks existing sessions', async () => {
    const h = await setup()
    await h.login()
    const token = (await h.agent.get('/api/auth/session')).body.csrfToken
    await h.firmStore.setFirmMemberStatus(h.firm.id, h.user.id, 'revoked')
    expect((await h.agent.get('/api/auth/session')).body.authenticated).toBe(false)
    expect((await h.agent.post('/api/quickbooks/connect').set('X-CSRF-Token', token)).status).toBe(401)
    expect((await h.login()).headers.location).toContain('not_authorized')
    expect(h.company).not.toHaveBeenCalled()
  })

  it('rejects multiple active firms and does not silently switch a session to a different firm', async () => {
    const h = await setup()
    await h.login()
    const second = await h.firmStore.createFirm('Second')
    await h.firmStore.addFirmMember(second.id, h.user.id, 'owner')
    expect((await h.agent.get('/api/auth/session')).body.authenticated).toBe(false)
    expect((await h.login()).headers.location).toContain('not_authorized')
    await h.firmStore.setFirmMemberStatus(h.firm.id, h.user.id, 'revoked')
    expect((await h.agent.get('/api/quickbooks/company')).status).toBe(401)
    expect((await h.login()).headers.location).toBe(`${origin}/`)
    expect((await h.agent.get('/api/quickbooks/company')).status).toBe(200)
  })

  it('fails closed when the membership store fails', async () => {
    const h = await setup()
    await h.login()
    vi.spyOn(h.firmStore, 'activeFirmMemberships').mockRejectedValue(new Error('database unavailable'))
    expect((await h.agent.get('/api/auth/session')).status).toBe(503)
    expect((await h.agent.get('/api/quickbooks/company')).status).toBe(503)
    expect(h.company).not.toHaveBeenCalled()
  })

  it('clears the previous identity on a new login and binds a successful login to the new user', async () => {
    const h = await setup()
    await h.login()
    const firstToken = (await h.agent.get('/api/auth/session')).body.csrfToken
    const second = await h.firmStore.createUser(issuer, 'second')
    await h.firmStore.addFirmMember(h.firm.id, second.id, 'owner')
    h.setIdentity({ ...baseIdentity, subject: 'second' })
    expect((await h.login()).headers.location).toBe(`${origin}/`)
    const current = await h.agent.get('/api/auth/session')
    expect(current.body.user.sub).toBe('second')
    expect(current.body.csrfToken).not.toBe(firstToken)
    expect((await h.agent.post('/api/quickbooks/connect').set('X-CSRF-Token', firstToken)).status).toBe(403)
    h.setIdentity({ ...baseIdentity, subject: 'unknown' })
    expect((await h.login()).headers.location).toContain('not_authorized')
    expect((await h.agent.get('/api/auth/session')).body.authenticated).toBe(false)
  })

  it('does not enable sign-in without a firm store', async () => {
    const app = createApp({
      config: { production: false, appOrigin: origin, corsOrigins: new Set([origin]), allowedEmails: new Set([baseIdentity.email]), sessionSecret: 'x'.repeat(48), webRoot: '/nonexistent' },
      quickbooks: {} as QuickBooksGateway,
      authProvider: { beginLogin: vi.fn(), completeLogin: vi.fn() },
      sessionStore: new session.MemoryStore(),
    })
    expect((await request(app).get('/api/auth/login')).status).toBe(503)
    expect((await request(app).get('/api/quickbooks/status')).status).toBe(401)
  })
})
