import express from 'express'
import session from 'express-session'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createCompanyLedgerApiRouter,
  type CompanyLedgerApiService,
} from './companyLedgerApi.js'
import { CompanyLedgerServiceError } from './companyLedgerService.js'

const companyId = 'c0ffee00-0000-4000-8000-000000000001'
const entryId = 'c0ffee00-0000-4000-8000-000000000002'
const accountId = 'c0ffee00-0000-4000-8000-000000000003'
const csrfToken = 'fictional-test-csrf-token'

const entry = {
  firmId: 'c0ffee00-0000-4000-8000-000000000004',
  companyId,
  id: entryId,
  periodKey: '2025-01',
  date: '2025-01-15',
  memo: 'Fictional test entry',
  status: 'draft' as const,
  version: 1,
  lines: [],
  createdAt: '2025-01-15T00:00:00.000Z',
  updatedAt: '2025-01-15T00:00:00.000Z',
}

const service: CompanyLedgerApiService = {
  listAccounts: vi.fn<CompanyLedgerApiService['listAccounts']>(async () => []),
  createAccount: vi.fn(),
  editAccount: vi.fn(),
  archiveAccount: vi.fn(),
  readAccountAudit: vi.fn(async () => []),
  readPeriods: vi.fn<CompanyLedgerApiService['readPeriods']>(async () => []),
  createJournalDraft: vi.fn<CompanyLedgerApiService['createJournalDraft']>(async () => entry),
  editJournalDraft: vi.fn<CompanyLedgerApiService['editJournalDraft']>(async () => entry),
  validateJournalDraft: vi.fn<CompanyLedgerApiService['validateJournalDraft']>(async () => ({ ok: true, version: 1 })),
  softDeleteJournalDraft: vi.fn<CompanyLedgerApiService['softDeleteJournalDraft']>(async () => ({
    id: entryId,
    status: 'deleted',
    version: 2,
  })),
  readJournalHistory: vi.fn<CompanyLedgerApiService['readJournalHistory']>(async () => ({
    entries: [],
    nextCursor: null,
  })),
  readJournalAudit: vi.fn<CompanyLedgerApiService['readJournalAudit']>(async () => ({ events: [], nextCursor: null })),
}

function createTestApp(localAccountManagement = false) {
  const app = express()
  app.use(express.json())
  app.use(session({
    secret: 'fictional-ledger-api-test-secret',
    resave: false,
    saveUninitialized: true,
  }))
  app.get('/test-login', (req, res) => {
    req.session.user = { sub: 'fictional-user', email: 'bookkeeper@example.invalid' }
    req.session.ownerIdentity = {
      issuer: 'https://identity.example.invalid',
      firmId: 'c0ffee00-0000-4000-8000-000000000004',
      userId: 'c0ffee00-0000-4000-8000-000000000005',
    }
    req.session.authenticatedAt = Date.now()
    req.session.csrfToken = csrfToken
    res.sendStatus(204)
  })
  app.get('/test-bypass', (req, res) => {
    req.session.user = { sub: 'dev-bypass', email: 'dev-bypass@localhost' }
    req.session.authenticatedAt = Date.now()
    req.session.csrfToken = csrfToken
    res.sendStatus(204)
  })
  app.use('/api/ledger', createCompanyLedgerApiRouter(service, {
    appOrigin: 'http://localhost:5173',
    localAccountManagement,
  }))
  return app
}

const validDraft = {
  date: '2025-01-15',
  memo: 'Fictional balanced test draft',
  expectedPeriodVersion: 1,
  lines: [
    { accountId, debitCents: 5000, creditCents: 0 },
    { accountId: 'c0ffee00-0000-4000-8000-000000000006', debitCents: 0, creditCents: 5000 },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('isolated company ledger API', () => {
  it('exposes account writes only when explicitly enabled and requires session, CSRF, and valid input', async () => {
    const body = { code: '7100', name: 'Fictional travel', description: 'Travel', accountClass: 'expense' }
    const disabled = request.agent(createTestApp())
    await disabled.get('/test-login').expect(204)
    await disabled.post(`/api/ledger/${companyId}/accounts`).set('X-CSRF-Token', csrfToken).send(body).expect(404)
    const app = createTestApp(true)
    await request(app).post(`/api/ledger/${companyId}/accounts`).send(body).expect(401)
    const agent = request.agent(app)
    await agent.get('/test-login').expect(204)
    await agent.post(`/api/ledger/${companyId}/accounts`).send(body).expect(403)
    await agent.post(`/api/ledger/${companyId}/accounts`).set('X-CSRF-Token', csrfToken)
      .send({ ...body, accountClass: 'invalid' }).expect(400)
    await agent.post(`/api/ledger/${companyId}/accounts`).set('X-CSRF-Token', csrfToken)
      .send({ ...body, companyId }).expect(400)
    expect(service.createAccount).not.toHaveBeenCalled()
  })

  it('requires a real authenticated session and rejects development-bypass sessions', async () => {
    const app = createTestApp()
    await request(app).get(`/api/ledger/${companyId}/accounts`).expect(401)
    const bypass = request.agent(app)
    await bypass.get('/test-bypass').expect(204)
    await bypass.get(`/api/ledger/${companyId}/accounts`).expect(401)
    expect(service.listAccounts).not.toHaveBeenCalled()
  })

  it('requires CSRF and the configured origin for every write', async () => {
    const agent = request.agent(createTestApp())
    await agent.get('/test-login').expect(204)
    await agent.post(`/api/ledger/${companyId}/journal-drafts`).send(validDraft).expect(403)
    await agent.post(`/api/ledger/${companyId}/journal-drafts`)
      .set('Origin', 'https://attacker.example')
      .set('X-CSRF-Token', csrfToken)
      .send(validDraft)
      .expect(403)
    await agent.post(`/api/ledger/${companyId}/journal-drafts`)
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send(validDraft)
      .expect(201)
    expect(service.createJournalDraft).toHaveBeenCalledWith(
      expect.anything(),
      companyId,
      expect.objectContaining({ date: validDraft.date }),
    )
  })

  it('validates request shapes and never accepts client-provided actor or company scope', async () => {
    const agent = request.agent(createTestApp())
    await agent.get('/test-login').expect(204)
    await agent.get(`/api/ledger/${companyId}/accounts`).expect(200, { accounts: [] })
    await agent.post(`/api/ledger/${companyId}/journal-drafts`)
      .set('X-CSRF-Token', csrfToken)
      .send({ ...validDraft, firmId: 'client-selected-firm' })
      .expect(400)
    expect(service.listAccounts).toHaveBeenCalledWith(expect.anything(), companyId)
    expect(service.createJournalDraft).not.toHaveBeenCalled()
  })

  it('routes draft lifecycle and history operations through the service', async () => {
    const agent = request.agent(createTestApp())
    await agent.get('/test-login').expect(204)
    const csrf = { 'X-CSRF-Token': csrfToken }
    await agent.get(`/api/ledger/${companyId}/periods`).expect(200, { periods: [] })
    await agent.get(`/api/ledger/${companyId}/journal-audit`).expect(200, { events: [], nextCursor: null })
    await agent.post(`/api/ledger/${companyId}/journal-drafts`).set(csrf).send(validDraft).expect(201)
    await agent.patch(`/api/ledger/${companyId}/journal-drafts/${entryId}`)
      .set(csrf)
      .send({ expectedVersion: 1, memo: 'Fictional edit', lines: validDraft.lines })
      .expect(200)
    await agent.get(`/api/ledger/${companyId}/journal-drafts/${entryId}/validation`)
      .expect(200, { valid: true, version: 1 })
    await agent.delete(`/api/ledger/${companyId}/journal-drafts/${entryId}`)
      .set(csrf)
      .send({ expectedVersion: 1, reason: 'Fictional test cleanup' })
      .expect(200)
    await agent.get(`/api/ledger/${companyId}/journal-history?limit=5`)
      .expect(200, { history: { entries: [], nextCursor: null } })
    expect(service.readPeriods).toHaveBeenCalledOnce()
    expect(service.createJournalDraft).toHaveBeenCalledOnce()
    expect(service.editJournalDraft).toHaveBeenCalledOnce()
    expect(service.validateJournalDraft).toHaveBeenCalledOnce()
    expect(service.softDeleteJournalDraft).toHaveBeenCalledOnce()
    expect(service.readJournalHistory).toHaveBeenCalledOnce()
  })

  it('validates and forwards journal history search and pagination', async () => {
    const agent = request.agent(createTestApp())
    await agent.get('/test-login').expect(204)
    await agent.get(`/api/ledger/${companyId}/journal-history`).query({ search: 'Travel %', limit: '1', beforeDate: '2025-01-15', beforeId: entryId }).expect(200)
    expect(service.readJournalHistory).toHaveBeenCalledWith(expect.anything(), companyId, {
      limit: 1, before: { date: '2025-01-15', id: entryId }, search: 'Travel %',
    })
    await agent.get(`/api/ledger/${companyId}/journal-history`).query({ search: 'x'.repeat(201) }).expect(400)
    await agent.get(`/api/ledger/${companyId}/journal-history`).query({ search: 'a\0b' }).expect(400)
    await agent.get(`/api/ledger/${companyId}/journal-history?search=a&search=b`).expect(400)
    expect(service.readJournalHistory).toHaveBeenCalledOnce()
  })

  it('validates audit cursors and protects recorded validation with CSRF', async () => {
    const app = createTestApp(true)
    await request(app).get(`/api/ledger/${companyId}/journal-audit`).expect(401)
    const agent = request.agent(app)
    await agent.get('/test-login').expect(204)
    const timestamp = '2025-01-15T12:34:56.123456Z'
    await agent.get(`/api/ledger/${companyId}/journal-audit`).query({
      limit: '7', beforeTimestamp: timestamp, beforeId: entryId, beforeSource: 'validation', search: 'JE-1',
    }).expect(200)
    expect(service.readJournalAudit).toHaveBeenCalledWith(expect.anything(), companyId, {
      limit: 7, before: { timestamp, id: entryId, source: 'validation' }, search: 'JE-1',
    })
    for (const query of [
      { limit: '101' }, { limit: '0' }, { beforeTimestamp: timestamp, beforeId: entryId },
      { beforeTimestamp: '2025-02-30T12:34:56.123456Z', beforeId: entryId, beforeSource: 'journal' },
      { beforeTimestamp: '2025-01-15T12:34:56.123Z', beforeId: entryId, beforeSource: 'journal' },
      { search: 'x'.repeat(201) }, { other: 'x' },
    ]) await agent.get(`/api/ledger/${companyId}/journal-audit`).query(query).expect(400)
    await agent.post(`/api/ledger/${companyId}/journal-drafts/${entryId}/validation`).send({}).expect(403)
    await agent.post(`/api/ledger/${companyId}/journal-drafts/${entryId}/validation`)
      .set('X-CSRF-Token', csrfToken).send({}).expect(200)
    expect(service.validateJournalDraft).toHaveBeenCalledWith(expect.anything(), companyId, entryId, true)
    const disabled = request.agent(createTestApp())
    await disabled.get('/test-login').expect(204)
    await disabled.post(`/api/ledger/${companyId}/journal-drafts/${entryId}/validation`)
      .set('X-CSRF-Token', csrfToken).send({}).expect(404)
  })

  it('requires CSRF and a destination period version for journal date edits', async () => {
    const agent = request.agent(createTestApp(true))
    await agent.get('/test-login').expect(204)
    const update = { expectedVersion: 1, date: '2025-02-01', expectedPeriodVersion: 1, reference: 'JE-0001', memo: 'Fictional edit', lines: validDraft.lines }
    await agent.patch(`/api/ledger/${companyId}/journal-drafts/${entryId}`).send(update).expect(403)
    await agent.patch(`/api/ledger/${companyId}/journal-drafts/${entryId}`).set('X-CSRF-Token', csrfToken).send({ ...update, expectedPeriodVersion: undefined }).expect(400)
    await agent.patch(`/api/ledger/${companyId}/journal-drafts/${entryId}`).set('X-CSRF-Token', csrfToken).send({ ...update, date: '2025-02-30' }).expect(400)
    await agent.patch(`/api/ledger/${companyId}/journal-drafts/${entryId}`).set('X-CSRF-Token', csrfToken).send(update).expect(200)
    expect(service.editJournalDraft).toHaveBeenCalledWith(expect.anything(), companyId, entryId, update)
  })

  it('maps known service authorization errors and hides unexpected failures', async () => {
    const agent = request.agent(createTestApp())
    await agent.get('/test-login').expect(204)
    vi.mocked(service.listAccounts).mockRejectedValueOnce(
      new CompanyLedgerServiceError('FORBIDDEN', 'Company access denied.'),
    )
    await agent.get(`/api/ledger/${companyId}/accounts`).expect(403, {
      error: 'Company access denied.',
      code: 'FORBIDDEN',
    })
    vi.mocked(service.listAccounts).mockRejectedValueOnce(new Error('Fictional database details'))
    await agent.get(`/api/ledger/${companyId}/accounts`).expect(500, {
      error: 'Company ledger operation failed.',
    })
  })
})
