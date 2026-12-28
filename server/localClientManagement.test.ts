import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { PostgresCompanyLedgerService } from './companyLedgerService.js'
import { migrations } from './migrations.js'
import { localClientManagementMigration } from './localClientManagementMigration.js'
import {
  createLocalClientManagementRouter,
  type LocalClientContext,
  type LocalClientDetails,
  type LocalClientManagementStore,
  type LocalClientProfile,
} from './localClientManagement.js'

const firmId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const otherFirmId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const details: LocalClientDetails = {
  name: 'Fictional Client One',
  contactName: 'Fictional Contact',
  email: 'contact@example.invalid',
  phone: '555-0100',
  businessType: 'Consulting',
  notes: 'Fictional test data',
  accountingSoftware: 'none',
}

class TestClientStore implements LocalClientManagementStore {
  readonly durable = true
  private readonly clients = new Map<string, LocalClientProfile>()

  async list(context: LocalClientContext) {
    return {
      accountType: 'bookkeeper' as const,
      clients: [...this.clients.values()].filter((client) => client.firmId === context.firmId),
    }
  }
  async get(context: LocalClientContext, id: string) {
    const client = this.clients.get(id)
    if (!client || client.firmId !== context.firmId) throw new Error('not found')
    return client
  }
  async create(context: LocalClientContext, value: LocalClientDetails) {
    const client: LocalClientProfile = {
      ...value, id: randomUUID(), firmId: context.firmId, archived: false, version: 1,
    }
    this.clients.set(client.id, client)
    return client
  }
  async update(context: LocalClientContext, id: string, version: number, change: LocalClientDetails | { archive: true }) {
    const current = await this.get(context, id)
    if (current.version !== version || current.archived) throw new Error('conflict')
    const next = { ...current, ...change, archived: 'archive' in change ? true : current.archived, version: version + 1 }
    this.clients.set(id, next)
    return next
  }
}

function appFor(store: LocalClientManagementStore, provisioned: string[] = [], failures = 0) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.session = {
      user: { sub: 'fictional-owner' },
      ownerIdentity: { issuer: 'http://localhost:18080/realms/ledgerops-local', firmId, userId },
      authenticatedAt: Date.now(),
    } as typeof req.session
    next()
  })
  const service: Pick<PostgresCompanyLedgerService, 'provisionPeriods'> = {
    async provisionPeriods(_actor, companyId) {
      provisioned.push(companyId)
      if (failures-- > 0) throw new Error('fictional setup failure')
      return []
    },
  }
  app.use('/api/local-ledger/clients', createLocalClientManagementRouter(store, service, () => new Date('2026-03-01T00:00:00.000Z')))
  return app
}

describe('local client management', () => {
  it('keeps onboarding migration 16 out of the production migration registry', () => {
    expect(localClientManagementMigration.version).toBe(16)
    expect(migrations.some((migration) => migration.version === localClientManagementMigration.version)).toBe(false)
  })

  it('creates two firm-scoped clients and initializes their separate books', async () => {
    const store = new TestClientStore()
    const provisioned: string[] = []
    const app = appFor(store, provisioned)
    const first = await request(app).post('/api/local-ledger/clients').send(details).expect(201)
    const second = await request(app).post('/api/local-ledger/clients').send({ ...details, name: 'Fictional Client Two' }).expect(201)

    expect(first.body.client.name).toBe('Fictional Client One')
    expect(second.body.client.name).toBe('Fictional Client Two')
    expect(first.body.client.id).not.toBe(second.body.client.id)
    expect(provisioned).toEqual([first.body.client.id, second.body.client.id])
    await request(app).get('/api/local-ledger/clients').expect(200).expect((response) => {
      expect(response.body.clients.map((client: LocalClientProfile) => client.name)).toEqual([
        'Fictional Client One', 'Fictional Client Two',
      ])
    })
    expect((await store.list({ firmId: otherFirmId, userId })).clients).toHaveLength(0)
  })

  it('rejects invalid client details, version conflicts, and unauthenticated access', async () => {
    const app = appFor(new TestClientStore())
    await request(app).post('/api/local-ledger/clients').send({ ...details, name: ' ' }).expect(400)
    await request(app).post('/api/local-ledger/clients').send({ ...details, email: 'not-an-email' }).expect(400)
    await request(app).get('/api/local-ledger/clients').expect(200)
    await request(app).patch(`/api/local-ledger/clients/${randomUUID()}`).send({
      ...details, expectedVersion: 0,
    }).expect(400)

    const unauthenticated = express()
    unauthenticated.use(express.json())
    unauthenticated.use('/api/local-ledger/clients', createLocalClientManagementRouter(new TestClientStore(), {
      async provisionPeriods() { return [] },
    }))
    await request(unauthenticated).get('/api/local-ledger/clients').expect(403)
  })

  it('returns the saved client after setup fails and retries setup without creating another client', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const store = new TestClientStore()
      const provisioned: string[] = []
      const app = appFor(store, provisioned, 1)
      const failed = await request(app).post('/api/local-ledger/clients').send(details).expect(503)
      expect(failed.body).toMatchObject({
        code: 'BOOKS_INITIALIZATION_FAILED',
        client: { name: details.name },
      })
      const id = failed.body.client.id as string
      await request(app).post(`/api/local-ledger/clients/${id}/initialize`).send({}).expect(200)
      expect(provisioned).toEqual([id, id])
      expect((await store.list({ firmId, userId })).clients).toHaveLength(1)
    } finally {
      log.mockRestore()
    }
  })

  it('saves edits and archives without deleting the client record', async () => {
    const store = new TestClientStore()
    const app = appFor(store)
    const created = await request(app).post('/api/local-ledger/clients').send(details).expect(201)
    const client = created.body.client as LocalClientProfile
    await request(app).patch(`/api/local-ledger/clients/${client.id}`)
      .send({ ...details, notes: 'Updated fictional note', expectedVersion: client.version }).expect(200)
    await request(app).post(`/api/local-ledger/clients/${client.id}/archive`)
      .send({ expectedVersion: client.version + 1 }).expect(200)
    const listed = await request(app).get('/api/local-ledger/clients').expect(200)
    expect(listed.body.clients).toHaveLength(1)
    expect(listed.body.clients[0]).toMatchObject({ archived: true, notes: 'Updated fictional note' })
  })
})
