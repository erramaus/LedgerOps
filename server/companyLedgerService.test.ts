import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import express from 'express'
import session from 'express-session'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccountingWorkspaceApiProvider } from '../src/services/accountingWorkspaceApi.js'
import { setCsrfToken } from '../src/services/apiClient.js'
import type { JournalAuditCursor } from '../shared/journalAudit.js'
import {
  companyLedgerActorFromSession,
  CompanyLedgerServiceError,
  PostgresCompanyLedgerService,
} from './companyLedgerService.js'
import { assertCompanyLedgerRuntimeRole } from './companyLedgerDatabase.js'
import {
  COMPANY_LEDGER_CONTEXT_SETTING,
  createCompanyLedgerContextToken,
} from './companyLedgerContext.js'
import { migrations, runMigrations } from './migrations.js'
import { localAccountingMigration } from './localAccountingMigration.js'
import { localJournalMigration } from './localJournalMigration.js'
import { localJournalAuditMigration } from './localJournalAuditMigration.js'
import { createCompanyLedgerApiRouter } from './companyLedgerApi.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
if (!database.ok && process.env.LEDGEROPS_REQUIRE_POSTGRES === 'true') {
  throw new Error(`Required company ledger service PostgreSQL tests cannot run: ${database.reason}`)
}

type Active = {
  schema: IsolatedSchema
  admin: pg.Pool
  app: pg.Pool
  service: PostgresCompanyLedgerService
  role: string
}
const active: Active[] = []

afterEach(async () => {
  for (const resource of active.splice(0)) {
    await resource.service.close()
    await resource.app.end()
    await resource.admin.query(`DROP OWNED BY ${pg.escapeIdentifier(resource.role)}`)
    await resource.admin.query(`DROP ROLE ${pg.escapeIdentifier(resource.role)}`)
    await resource.admin.end()
    await resource.schema.cleanup()
  }
})

async function setup(localAccounts = false, journalMigration = true) {
  if (!database.ok) throw new Error('A safe PostgreSQL test database is required.')
  const schema = await createIsolatedSchema(database.url)
  const admin = new pg.Pool({ connectionString: schema.url, max: 8 })
  let role: string | undefined
  let roleCreated = false
  let app: pg.Pool | undefined
  let service: PostgresCompanyLedgerService | undefined
  try {
    await runMigrations(admin, localAccounts
      ? [...migrations, localAccountingMigration, ...(journalMigration ? [localJournalMigration, localJournalAuditMigration] : [])]
      : migrations)
    const contextSecret = randomBytes(32)
    await admin.query(
      'INSERT INTO ledgerops_context_keys(key_id,key_value) VALUES(1,$1)',
      [contextSecret],
    )

    const firmId = randomUUID()
    const companyId = randomUUID()
    const ownerId = randomUUID()
    const bookkeeperId = randomUUID()
    const viewerId = randomUUID()
    const debitAccountId = randomUUID()
    const creditAccountId = randomUUID()
    const issuer = 'https://ledger-service-fixture.example'
    const ownerSubject = randomUUID()
    const bookkeeperSubject = randomUUID()
    const viewerSubject = randomUUID()
    await admin.query('INSERT INTO firms(id,name,account_type) VALUES($1,$2,$3)', [firmId, 'Fictional ledger service firm', 'bookkeeper'])
    await admin.query(
      'INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3),($4,$2,$5),($6,$2,$7)',
      [ownerId, issuer, ownerSubject, bookkeeperId, bookkeeperSubject, viewerId, viewerSubject],
    )
    await admin.query(
      `INSERT INTO firm_memberships(firm_id,user_id,role,status)
       VALUES($1,$2,'owner','active'),($1,$3,'bookkeeper','active'),($1,$4,'client_viewer','active')`,
      [firmId, ownerId, bookkeeperId, viewerId],
    )
    await admin.query('INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3)', [companyId, firmId, 'Fictional service company'])
    await admin.query(
      `INSERT INTO client_memberships(firm_id,client_id,user_id,status)
     VALUES($1,$2,$3,'active'),($1,$2,$4,'active'),($1,$2,$5,'active')`,
      [firmId, companyId, ownerId, bookkeeperId, viewerId],
    )
    const seed = await admin.connect()
    try {
      await seed.query('BEGIN')
      const ownerContext = createCompanyLedgerContextToken({
        issuer,
        subject: ownerSubject,
        firmId,
        userId: ownerId,
      }, companyId, contextSecret)
      await seed.query(
        'SELECT set_config($1,$2,true)',
        [COMPANY_LEDGER_CONTEXT_SETTING, ownerContext],
      )
      await seed.query(
        `INSERT INTO company_ledger_accounts
       (firm_id,company_id,id,code,name,account_class,created_by,updated_by)
       VALUES($1,$2,$3,'1000','Fictional Cash','asset',$4,$4),
             ($1,$2,$5,'3000','Fictional Equity','equity',$4,$4)`,
        [firmId, companyId, debitAccountId, ownerId, creditAccountId],
      )
      for (const id of [debitAccountId, creditAccountId]) {
        await seed.query(
          `INSERT INTO company_ledger_audit
       (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
       VALUES($1,$2,$3,'account',$4,$5,'account.create',NULL,1)`,
          [randomUUID(), firmId, companyId, id, ownerId],
        )
      }
      await seed.query('COMMIT')
    } catch (error) {
      await seed.query('ROLLBACK')
      throw error
    } finally {
      seed.release()
    }

    role = `ledgerops_app_${randomBytes(6).toString('hex')}`
    const password = randomBytes(24).toString('hex')
    await admin.query(`CREATE ROLE ${pg.escapeIdentifier(role)} LOGIN PASSWORD '${password}'`)
    roleCreated = true
    await admin.query(`GRANT USAGE ON SCHEMA ${pg.escapeIdentifier(schema.schema)} TO ${pg.escapeIdentifier(role)}`)
    await admin.query(
      `GRANT EXECUTE ON FUNCTION ledgerops_company_context_claims(),
       ledgerops_company_scope_allowed(uuid,uuid,boolean),
       ledgerops_context_key_configured()
       TO ${pg.escapeIdentifier(role)}`,
    )
    await admin.query(
      `GRANT SELECT ON firms, firm_users, firm_memberships, firm_clients, client_memberships
     TO ${pg.escapeIdentifier(role)}`,
    )
    await admin.query(`GRANT SELECT, INSERT, UPDATE ON company_ledger_settings TO ${pg.escapeIdentifier(role)}`)
    await admin.query(`GRANT SELECT, UPDATE ON company_ledger_accounts TO ${pg.escapeIdentifier(role)}`)
    if (localAccounts) {
      await admin.query(`GRANT INSERT ON company_ledger_accounts TO ${pg.escapeIdentifier(role)}`)
      await admin.query(`GRANT SELECT ON ledgerops_local_system_accounts TO ${pg.escapeIdentifier(role)}`)
      await admin.query(
        'INSERT INTO ledgerops_local_system_accounts(firm_id,company_id,account_id) VALUES($1,$2,$3)',
        [firmId, companyId, debitAccountId],
      )
    }
    await admin.query(`GRANT SELECT, INSERT, UPDATE ON company_accounting_periods TO ${pg.escapeIdentifier(role)}`)
    await admin.query(`GRANT SELECT, INSERT, UPDATE ON company_journal_entries TO ${pg.escapeIdentifier(role)}`)
    await admin.query(`GRANT SELECT, INSERT, DELETE ON company_journal_lines TO ${pg.escapeIdentifier(role)}`)
    await admin.query(`GRANT SELECT ON company_transaction_references TO ${pg.escapeIdentifier(role)}`)
    await admin.query(`GRANT SELECT, INSERT ON company_ledger_audit TO ${pg.escapeIdentifier(role)}`)
    if (localAccounts && journalMigration) {
      await admin.query(`GRANT SELECT, INSERT ON ledgerops_local_journal_validations TO ${pg.escapeIdentifier(role)}`)
    }

    const appUrl = new URL(schema.url)
    appUrl.username = role
    appUrl.password = password
    app = new pg.Pool({ connectionString: appUrl.toString(), max: 8 })
    service = new PostgresCompanyLedgerService(appUrl.toString(), () => new Date(), contextSecret, localAccounts)
    const resource = { schema, admin, app, service, role, contextSecret }
    active.push(resource)
    return {
      ...resource,
      firmId,
      companyId,
      ownerId,
      bookkeeperId,
      viewerId,
      debitAccountId,
      creditAccountId,
      issuer,
      ownerSubject,
      bookkeeperSubject,
      viewerSubject,
      actorFor(userId: string, subject: string, name?: string) {
        return companyLedgerActorFromSession({
          user: { sub: subject, name },
          ownerIdentity: { issuer, firmId, userId },
          authenticatedAt: Date.now(),
        })
      },
    }
  } catch (error) {
    const cleanupErrors: unknown[] = []
    if (service) {
      try {
        await service.close()
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    }
    if (app) {
      try {
        await app.end()
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    }
    if (roleCreated && role) {
      try {
        await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
      try {
        await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    }
    try {
      await admin.end()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    try {
      await schema.cleanup()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length) {
      throw new AggregateError([error, ...cleanupErrors], 'Company ledger test setup and cleanup both failed.')
    }
    throw error
  }
}

const lines = (debitAccountId: string, creditAccountId: string) => [
  { accountId: debitAccountId, debitCents: 5000, creditCents: 0, memo: 'Fictional debit' },
  { accountId: creditAccountId, debitCents: 0, creditCents: 5000, memo: 'Fictional credit' },
]

function databaseContext(
  fixture: Awaited<ReturnType<typeof setup>>,
  companyId: string,
  userId: string,
  subject: string,
) {
  return createCompanyLedgerContextToken({
    issuer: fixture.issuer,
    subject,
    firmId: fixture.firmId,
    userId,
  }, companyId, fixture.contextSecret)
}

describe('company ledger service session actor', () => {
  it('rejects missing, bypass-only, and expired authentication sessions', () => {
    expect(() => companyLedgerActorFromSession({})).toThrow(CompanyLedgerServiceError)
    expect(() => companyLedgerActorFromSession({
      user: { sub: 'demo' },
      authenticatedAt: Date.now(),
    })).toThrow(CompanyLedgerServiceError)
    expect(() => companyLedgerActorFromSession({
      user: { sub: 'owner' },
      ownerIdentity: { issuer: 'https://issuer.example', firmId: randomUUID(), userId: randomUUID() },
      authenticatedAt: 1,
    })).toThrow(CompanyLedgerServiceError)
  })
})

describe('company ledger service input validation', () => {
  it('rejects invalid journal dates and impossible history cursors before database access', async () => {
    const service = new PostgresCompanyLedgerService('postgres://unused:unused@127.0.0.1:1/unused')
    const actor = companyLedgerActorFromSession({
      user: { sub: randomUUID() },
      ownerIdentity: { issuer: 'https://ledger-service-fixture.example', firmId: randomUUID(), userId: randomUUID() },
      authenticatedAt: Date.now(),
    })
    try {
      await expect(service.createJournalDraft(actor, randomUUID(), {
        date: '2025-02-31',
        memo: 'Invalid date',
        expectedPeriodVersion: 1,
        lines: [],
      })).rejects.toMatchObject({ code: 'INVALID' })
      await expect(service.readJournalHistory(actor, randomUUID(), {
        before: { date: '2025-02-31', id: randomUUID() },
      })).rejects.toMatchObject({ code: 'INVALID' })
    } finally {
      await service.close()
    }
  })
})

describe.skipIf(!database.ok)('PostgreSQL company ledger service', () => {
  it('manages local accounts through authenticated API transactions with isolation, audit, and reference protection', async () => {
    const fixture = await setup(true)
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const viewer = fixture.actorFor(fixture.viewerId, fixture.viewerSubject)
    const app = express()
    app.use(express.json())
    app.use(session({ secret: 'fictional-account-test-session', resave: false, saveUninitialized: false }))
    app.get('/test-login', (req, res) => {
      req.session.user = { sub: fixture.ownerSubject, email: 'fictional@example.invalid' }
      req.session.ownerIdentity = { issuer: fixture.issuer, firmId: fixture.firmId, userId: fixture.ownerId }
      req.session.authenticatedAt = Date.now()
      req.session.csrfToken = 'fictional-csrf-token'
      res.sendStatus(204)
    })
    app.use('/api/ledger', createCompanyLedgerApiRouter(fixture.service, { appOrigin: 'http://localhost:5173', localAccountManagement: true }))
    const agent = request.agent(app)
    const base = `/api/ledger/${fixture.companyId}`
    const csrf = { 'X-CSRF-Token': 'fictional-csrf-token' }
    const input = { code: '7100', name: 'Fictional travel', description: 'Travel costs', accountClass: 'expense' as const }
    await agent.post(`${base}/accounts`).send(input).expect(401)
    await agent.get('/test-login').expect(204)
    await agent.post(`${base}/accounts`).send(input).expect(403)
    await agent.post(`${base}/accounts`).set(csrf).send({ ...input, code: 'bad number' }).expect(400)
    await agent.post(`${base}/accounts`).set(csrf).send({ ...input, accountClass: 'unknown' }).expect(400)
    await expect(fixture.service.createAccount(viewer, fixture.companyId, input)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(fixture.service.createAccount(owner, randomUUID(), input)).rejects.toMatchObject({ code: 'FORBIDDEN' })

    const created = (await agent.post(`${base}/accounts`).set(csrf).send(input).expect(201)).body.account
    await agent.post(`${base}/accounts`).set(csrf).send({ ...input, name: 'Another name' }).expect(409)
    await agent.post(`${base}/accounts`).set(csrf).send({ ...input, code: '7101', name: 'fictional TRAVEL' }).expect(409)
    const edited = (await agent.patch(`${base}/accounts/${created.id}`).set(csrf)
      .send({ ...input, name: 'Fictional travel edited', description: 'Updated costs', expectedVersion: 1 }).expect(200)).body.account
    expect(edited).toMatchObject({ name: 'Fictional travel edited', description: 'Updated costs', version: 2 })
    await agent.patch(`${base}/accounts/${created.id}`).set(csrf).send({ ...input, expectedVersion: 1 }).expect(409)
    const fresh = new PostgresCompanyLedgerService(fixture.app.options.connectionString!, () => new Date(), fixture.contextSecret, true)
    try {
      expect(await fresh.listAccounts(owner, fixture.companyId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: created.id, name: edited.name, description: edited.description, version: 2 }),
      ]))
    } finally { await fresh.close() }
    await agent.post(`${base}/accounts/${created.id}/archive`).set(csrf).send({ expectedVersion: 2 }).expect(200)
    await expect(runMigrations(fixture.admin, [...migrations, localAccountingMigration, localJournalMigration, localJournalAuditMigration])).resolves.toEqual([])
    expect(await fixture.service.listAccounts(owner, fixture.companyId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: created.id, name: edited.name, description: edited.description, status: 'inactive' }),
    ]))
    const audit = (await agent.get(`${base}/account-audit`).expect(200)).body.events
    expect(audit.filter((event: { recordId: string }) => event.recordId === created.id)
      .map((event: { action: string }) => event.action)).toEqual(['account.archive', 'account.update', 'account.create'])

    const accounts = await fixture.service.listAccounts(owner, fixture.companyId)
    const system = accounts.find((account) => account.id === fixture.debitAccountId)!
    expect(system.systemManaged).toBe(true)
    const updatedSystem = await fixture.service.editAccount(owner, fixture.companyId, system.id, system.version, {
      code: system.code, name: system.name, description: 'Protected account description', accountClass: system.accountClass,
    })
    expect(updatedSystem.description).toBe('Protected account description')
    await expect(fixture.service.archiveAccount(owner, fixture.companyId, system.id, updatedSystem.version)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(fixture.service.editAccount(owner, fixture.companyId, system.id, updatedSystem.version, {
      code: '9999', name: system.name, description: '', accountClass: system.accountClass,
    })).rejects.toMatchObject({ code: 'CONFLICT' })
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01')
    const used = await fixture.service.createAccount(owner, fixture.companyId, { ...input, code: '7102', name: 'Fictional referenced' })
    const draft = await fixture.service.createJournalDraft(owner, fixture.companyId, {
      date: '2025-01-15', memo: 'Reference check', expectedPeriodVersion: 1,
      lines: lines(used.id, fixture.creditAccountId),
    })
    expect((await fixture.service.listAccounts(owner, fixture.companyId)).find((account) => account.id === used.id)?.hasJournalReferences).toBe(true)
    await expect(fixture.service.archiveAccount(owner, fixture.companyId, used.id, used.version)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(fixture.service.editAccount(owner, fixture.companyId, used.id, used.version, {
      ...input, code: '7200', name: used.name,
    })).rejects.toMatchObject({ code: 'CONFLICT' })
    const renamed = await fixture.service.editAccount(owner, fixture.companyId, used.id, used.version, {
      ...input, code: used.code, name: 'Referenced renamed', description: 'Allowed description',
    })
    expect(renamed).toMatchObject({ name: 'Referenced renamed', version: 2 })
    await fixture.service.softDeleteJournalDraft(owner, fixture.companyId, draft.id, draft.version, 'Fictional cleanup')
    await expect(fixture.service.archiveAccount(owner, fixture.companyId, used.id, renamed.version)).rejects.toMatchObject({ code: 'CONFLICT' })
    const client = await fixture.app.connect()
    try {
      await client.query('BEGIN')
      await expect(assertCompanyLedgerRuntimeRole(client)).rejects.toThrow()
      await assertCompanyLedgerRuntimeRole(client, { localAccountManagement: true })
      await client.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(fixture, fixture.companyId, fixture.ownerId, fixture.ownerSubject)])
      await expect(client.query(
        'DELETE FROM ledgerops_local_system_accounts WHERE firm_id=$1 AND company_id=$2',
        [fixture.firmId, fixture.companyId],
      )).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK')
      await client.query('BEGIN')
      await client.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(fixture, fixture.companyId, fixture.ownerId, fixture.ownerSubject)])
      await expect(client.query(
        `UPDATE company_ledger_accounts SET status='inactive',updated_by=$4,version=version+1
         WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [fixture.firmId, fixture.companyId, used.id, fixture.ownerId],
      )).rejects.toMatchObject({ code: '23514' })
    } finally { await client.query('ROLLBACK'); client.release() }
  })

  it('persists authenticated API drafts with authorization, CSRF, audit and revocation', async () => {
    const fixture = await setup(true)
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01')
    const app = express()
    app.use(express.json())
    app.use(session({ secret: 'fictional-test-session-secret-only', resave: false, saveUninitialized: false }))
    app.get('/test-login', (req, res) => {
      req.session.user = { sub: fixture.ownerSubject, email: 'fictional@example.invalid', name: 'Fictional Owner' }
      req.session.ownerIdentity = { issuer: fixture.issuer, firmId: fixture.firmId, userId: fixture.ownerId }
      req.session.authenticatedAt = Date.now()
      req.session.csrfToken = 'fictional-csrf-token'
      res.sendStatus(204)
    })
    app.get('/test-expire', (req, res) => { req.session.authenticatedAt = 1; res.sendStatus(204) })
    app.use('/api/ledger', createCompanyLedgerApiRouter(fixture.service, { appOrigin: 'http://localhost:5173', localAccountManagement: true }))
    const agent = request.agent(app)
    const base = `/api/ledger/${fixture.companyId}`
    await agent.get(`${base}/accounts`).expect(401)
    const login = await agent.get('/test-login').expect(204)
    const payload = { date: '2025-01-15', memo: 'Fictional API draft', expectedPeriodVersion: 1, lines: lines(fixture.debitAccountId, fixture.creditAccountId) }
    await agent.post(`${base}/journal-drafts`).send(payload).expect(403)
    const csrf = { 'X-CSRF-Token': 'fictional-csrf-token' }
    await agent.post(`${base}/journal-drafts`).set('X-CSRF-Token', 'invalid-token').send(payload).expect(403)
    await agent.post(`${base}/journal-drafts`).set(csrf).send({ ...payload, actorName: 'Impersonator' }).expect(400)
    await agent.post(`${base}/journal-drafts`).set(csrf).send({ ...payload, lines: [{ ...payload.lines[0], debitCents: 2 }, payload.lines[1]] }).expect(400)
    const created = await agent.post(`${base}/journal-drafts`).set(csrf).send(payload).expect(201)
    const id = created.body.entry.id as string
    await agent.get(`${base}/journal-drafts/${id}/validation`).expect(200)
    await agent.get(`${base}/journal-history`).expect(200).expect((res) => {
      expect(res.body.history.entries).toMatchObject([{ id, memo: 'Fictional API draft' }])
    })
    const cookieHeader = login.headers['set-cookie']
    if (!Array.isArray(cookieHeader) || typeof cookieHeader[0] !== 'string') throw new Error('Test login did not issue a session cookie.')
    const cookie = cookieHeader[0].split(';')[0]
    const server = await new Promise<import('node:http').Server>((resolve, reject) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
      listening.once('error', reject)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind a TCP port.')
    const actualFetch = globalThis.fetch
    try {
      vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        headers.set('Cookie', cookie)
        return actualFetch(`http://127.0.0.1:${address.port}${input}`, { ...init, headers })
      })
      setCsrfToken('fictional-csrf-token')
      const provider = createAccountingWorkspaceApiProvider()
      expect((await provider.load(fixture.companyId)).entries).toMatchObject([{ id, memo: 'Fictional API draft' }])
      expect(await provider.validate(fixture.companyId, id)).toEqual({ valid: true, version: 1 })
      expect((await createAccountingWorkspaceApiProvider().load(fixture.companyId)).entries).toMatchObject([{ id }])
      const viaProvider = await provider.create(fixture.companyId, { ...payload, memo: 'Provider draft' })
      expect((await createAccountingWorkspaceApiProvider().load(fixture.companyId)).entries).toEqual(expect.arrayContaining([expect.objectContaining({ id: viaProvider.id })]))
      const edited = await provider.edit(fixture.companyId, viaProvider.id, { expectedVersion: 1, memo: 'Provider edit', lines: payload.lines })
      expect(edited.version).toBe(2)
      expect((await createAccountingWorkspaceApiProvider().load(fixture.companyId)).entries)
        .toEqual(expect.arrayContaining([expect.objectContaining({ id: viaProvider.id, memo: 'Provider edit', version: 2 })]))
      await expect(provider.edit(fixture.companyId, viaProvider.id, { expectedVersion: 1, memo: 'Stale provider edit', lines: payload.lines })).rejects.toMatchObject({ code: 'CONFLICT' })
      const providerAudits = await fixture.admin.query(
        `SELECT action FROM company_ledger_audit WHERE record_type='journal-entry' AND record_id=$1 ORDER BY resulting_version`, [viaProvider.id],
      )
      expect(providerAudits.rows.map((row) => row.action)).toEqual(['journal.draft', 'journal.update'])
      await provider.remove(fixture.companyId, viaProvider.id, 2, 'Fictional cleanup')
      expect((await provider.audit!(fixture.companyId)).events.filter((event) => event.recordId === viaProvider.id))
        .toMatchObject([
          { action: 'journal.delete', actorName: 'Fictional Owner' },
          { action: 'journal.update', actorName: 'Fictional Owner' },
          { action: 'journal.draft', actorName: 'Fictional Owner' },
        ])
    } finally {
      setCsrfToken(null)
      vi.unstubAllGlobals()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
    const postingAttempt = await fixture.app.connect()
    try {
      await postingAttempt.query('BEGIN')
      await postingAttempt.query('SELECT set_config($1,$2,true)', [
        COMPANY_LEDGER_CONTEXT_SETTING,
        databaseContext(fixture, fixture.companyId, fixture.ownerId, fixture.ownerSubject),
      ])
      await expect(postingAttempt.query(
        `UPDATE company_journal_entries SET status='posted',posted_by=$4,updated_by=$4,version=version+1
         WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [fixture.firmId, fixture.companyId, id, fixture.ownerId],
      )).rejects.toMatchObject({ code: '23514', constraint: 'company_journal_posting_disabled' })
    } finally {
      await postingAttempt.query('ROLLBACK')
      postingAttempt.release()
    }
    await agent.get('/test-expire').expect(204)
    await agent.get(`${base}/accounts`).expect(401)
    await agent.get('/test-login').expect(204)
    await agent.get(`/api/ledger/${randomUUID()}/accounts`).expect(403)
    await agent.patch(`${base}/journal-drafts/${id}`).set(csrf)
      .send({ expectedVersion: 1, memo: 'Updated fictional API draft', lines: payload.lines }).expect(200)
    await agent.patch(`${base}/journal-drafts/${id}`).set(csrf)
      .send({ expectedVersion: 1, memo: 'Stale', lines: payload.lines }).expect(409)
    await agent.delete(`${base}/journal-drafts/${id}`).set(csrf).send({ expectedVersion: 2, reason: 'Fictional cleanup' }).expect(200)
    const audits = await fixture.admin.query(
      `SELECT action FROM company_ledger_audit WHERE record_type='journal-entry' AND record_id=$1 ORDER BY resulting_version`, [id],
    )
    expect(audits.rows.map((row) => row.action)).toEqual(['journal.draft', 'journal.update', 'journal.delete'])
    await fixture.admin.query("UPDATE client_memberships SET status='revoked' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3", [fixture.firmId, fixture.companyId, fixture.ownerId])
    await agent.get(`${base}/accounts`).expect(403)
    await agent.get(`${base}/journal-audit`).expect(403)
  })
  it('uses verified session names without rewriting older audit events', async () => {
    const fixture = await setup(true)
    const oldOwner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject, 'Alex "Case"')
    const viewer = fixture.actorFor(fixture.viewerId, fixture.viewerSubject, 'Fictional Viewer')
    await fixture.service.provisionPeriods(oldOwner, fixture.companyId, '2025-01', '2025-02')
    const draft = await fixture.service.createJournalDraft(oldOwner, fixture.companyId, {
      date: '2025-01-15', memo: 'Old draft', expectedPeriodVersion: 1,
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })
    const original = await fixture.admin.query(
      `SELECT details FROM company_ledger_audit WHERE record_type='journal-entry' AND record_id=$1`, [draft.id],
    )
    expect((await fixture.service.readJournalAudit(owner, fixture.companyId)).events)
      .toMatchObject([{ actorId: fixture.ownerId, actorName: 'Alex "Case"' }])
    expect((await fixture.service.readJournalAudit(viewer, fixture.companyId)).events)
      .toMatchObject([{ actorId: fixture.ownerId, actorName: null }])
    const invalidName = fixture.actorFor(fixture.ownerId, fixture.ownerSubject, 'Invalid\u0000name')
    expect((await fixture.service.readJournalAudit(invalidName, fixture.companyId)).events)
      .toMatchObject([{ actorId: fixture.ownerId, actorName: null }])
    expect((await fixture.service.readJournalAudit(owner, fixture.companyId, { search: '"case"' })).events).toHaveLength(1)

    await fixture.service.validateJournalDraft(viewer, fixture.companyId, draft.id, true)
    const edited = await fixture.service.editJournalDraft(owner, fixture.companyId, draft.id, {
      expectedVersion: 1, date: '2025-02-01', expectedPeriodVersion: 1, reference: 'JE-NAME',
      memo: 'Named edit', lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })
    await fixture.service.softDeleteJournalDraft(owner, fixture.companyId, draft.id, edited.version, 'Fictional deletion')
    const result = await fixture.service.readJournalAudit(viewer, fixture.companyId)
    expect(result.events).toMatchObject([
      { action: 'journal.delete', actorId: fixture.ownerId, actorName: 'Alex "Case"' },
      { action: 'journal.update', actorId: fixture.ownerId, actorName: 'Alex "Case"' },
      { action: 'journal.validation', actorId: fixture.viewerId, actorName: 'Fictional Viewer', resultingVersion: 1 },
      { action: 'journal.draft', actorId: fixture.ownerId, actorName: null },
    ])
    expect((await fixture.service.readJournalAudit(viewer, fixture.companyId, { search: '"case"' })).events).toHaveLength(2)
    expect((await fixture.admin.query(
      `SELECT details FROM company_ledger_audit WHERE record_type='journal-entry' AND record_id=$1 AND resulting_version=1`, [draft.id],
    )).rows).toEqual(original.rows)
    const otherCompany = randomUUID()
    await fixture.admin.query('INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3)', [otherCompany, fixture.firmId, 'Other fictional company'])
    await fixture.admin.query(
      `INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')`,
      [fixture.firmId, otherCompany, fixture.ownerId],
    )
    const otherOwner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject, 'Other Company Name')
    const debit = await fixture.service.createAccount(otherOwner, otherCompany, { code: '1000', name: 'Cash', description: '', accountClass: 'asset' })
    const credit = await fixture.service.createAccount(otherOwner, otherCompany, { code: '3000', name: 'Equity', description: '', accountClass: 'equity' })
    await fixture.service.provisionPeriods(otherOwner, otherCompany, '2025-01', '2025-01')
    await fixture.service.createJournalDraft(otherOwner, otherCompany, {
      date: '2025-01-15', memo: 'Other company draft', expectedPeriodVersion: 1, lines: lines(debit.id, credit.id),
    })
    expect((await fixture.service.readJournalAudit(owner, fixture.companyId, { search: 'Other Company Name' })).events).toEqual([])
    await expect(fixture.service.readJournalAudit(viewer, otherCompany, { search: 'Other Company Name' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
  it('paginates and searches all scoped audit events without losing equal timestamps', async () => {
    const fixture = await setup(true)
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const viewer = fixture.actorFor(fixture.viewerId, fixture.viewerSubject)
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-02')
    const draft = await fixture.service.createJournalDraft(owner, fixture.companyId, {
      date: '2025-01-15', reference: 'JE-AUDIT', memo: 'Fictional audit draft', expectedPeriodVersion: 1,
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })
    const client = await fixture.app.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT set_config($1,$2,true)', [
        COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(fixture, fixture.companyId, fixture.ownerId, fixture.ownerSubject),
      ])
      await client.query(
        `INSERT INTO ledgerops_local_journal_validations
         (id,firm_id,company_id,entry_id,actor_id,entry_version,valid,details)
         SELECT gen_random_uuid(),$1,$2,$3,$4,1,true,
           jsonb_build_object('memo', CASE WHEN n = 1 THEN 'Rare old audit needle' ELSE 'Fictional validation' END)
         FROM generate_series(1,105) AS n`,
        [fixture.firmId, fixture.companyId, draft.id, fixture.ownerId],
      )
      await client.query('COMMIT')
      await client.query('BEGIN')
      await client.query('SELECT set_config($1,$2,true)', [
        COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(fixture, fixture.companyId, fixture.ownerId, fixture.ownerSubject),
      ])
      await expect(client.query('DELETE FROM ledgerops_local_journal_validations')).rejects.toMatchObject({ code: '42501' })
    } finally { await client.query('ROLLBACK'); client.release() }

    await expect(fixture.service.validateJournalDraft(viewer, fixture.companyId, draft.id, true))
      .resolves.toMatchObject({ ok: true, version: 1 })
    const ids: string[] = []
    let before: JournalAuditCursor | undefined
    do {
      const page = await fixture.service.readJournalAudit(owner, fixture.companyId, { limit: 7, before })
      ids.push(...page.events.map((event) => event.id))
      if (page.nextCursor) expect(page.nextCursor.timestamp).toMatch(/\.\d{6}Z$/)
      before = page.nextCursor ?? undefined
    } while (before)
    expect(ids).toHaveLength(107)
    expect(new Set(ids).size).toBe(107)
    const found = await fixture.service.readJournalAudit(viewer, fixture.companyId, { search: 'rare old audit needle' })
    expect(found.events).toMatchObject([{ action: 'journal.validation', memo: 'Rare old audit needle' }])
    expect(found.nextCursor).toBeNull()
    await expect(fixture.service.readJournalAudit(owner, randomUUID(), { limit: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(fixture.service.readJournalAudit(owner, fixture.companyId, { before: { timestamp: 'invalid', id: draft.id, source: 'journal' } }))
      .rejects.toMatchObject({ code: 'INVALID' })
    expect((await fixture.service.readJournalHistory(owner, fixture.companyId)).entries[0].version).toBe(1)
    const updated = await fixture.service.editJournalDraft(owner, fixture.companyId, draft.id, {
      expectedVersion: 1, date: '2025-02-01', expectedPeriodVersion: 1, reference: 'JE-AUDIT-EDITED',
      memo: 'Updated "fictional" audit draft', lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })
    await fixture.service.softDeleteJournalDraft(owner, fixture.companyId, draft.id, updated.version, 'Fictional deletion')
    const edits = await fixture.service.readJournalAudit(owner, fixture.companyId, { search: 'JE-AUDIT-EDITED' })
    expect(edits.events).toMatchObject([
      { action: 'journal.delete', reference: 'JE-AUDIT-EDITED', reason: 'Fictional deletion' },
      { action: 'journal.update', details: {
        previous: { date: '2025-01-15', reference: 'JE-AUDIT', memo: 'Fictional audit draft' },
        current: { date: '2025-02-01', reference: 'JE-AUDIT-EDITED', memo: 'Updated "fictional" audit draft' },
      } },
    ])
    expect((await fixture.service.readJournalAudit(owner, fixture.companyId, { search: '"fictional"' })).events)
      .toHaveLength(2)
  })

  it('grants read-only access without write permission', async () => {
    const fixture = await setup()
    const viewer = fixture.actorFor(fixture.viewerId, fixture.viewerSubject)

    await expect(fixture.service.listAccounts(viewer, fixture.companyId)).resolves.toHaveLength(2)
    await expect(fixture.service.provisionPeriods(viewer, fixture.companyId, '2025-01', '2025-01'))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(fixture.service.createJournalDraft(viewer, fixture.companyId, {
      date: '2025-01-15',
      memo: 'Fictional viewer draft',
      expectedPeriodVersion: 1,
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('provisions calendar months idempotently and audits configurable fiscal-year settings', async () => {
    const fixture = await setup()
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const periods = await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-11', '2026-02')
    expect(periods.map(({ key, startDate, endDate }) => [key, startDate, endDate])).toEqual([
      ['2025-11', '2025-11-01', '2025-11-30'],
      ['2025-12', '2025-12-01', '2025-12-31'],
      ['2026-01', '2026-01-01', '2026-01-31'],
      ['2026-02', '2026-02-01', '2026-02-28'],
    ])
    await expect(fixture.service.provisionPeriods(owner, fixture.companyId, '2025-11', '2026-02'))
      .resolves.toHaveLength(4)
    const configured = await fixture.service.setFiscalYearStartMonth(owner, fixture.companyId, 7, 1)
    expect(configured).toEqual({ month: 7, version: 2 })
    await expect(fixture.service.setFiscalYearStartMonth(owner, fixture.companyId, 4, 1))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    const audit = await fixture.admin.query(
      `SELECT action,previous_version,resulting_version,details
       FROM company_ledger_audit WHERE firm_id=$1 AND company_id=$2 AND record_type='period'
       ORDER BY record_id`,
      [fixture.firmId, fixture.companyId],
    )
    expect(audit.rows).toHaveLength(4)
    expect((await fixture.admin.query(
      `SELECT action,previous_version,resulting_version,details
       FROM company_ledger_audit WHERE record_type='settings' ORDER BY resulting_version`,
    )).rows).toMatchObject([
      { action: 'settings.create', previous_version: null, resulting_version: 1 },
      { action: 'settings.update', previous_version: 1, resulting_version: 2, details: { fiscalYearStartMonth: 7 } },
    ])
  })

  it('creates, validates, edits, paginates, and soft-deletes drafts with audit and optimistic versions', async () => {
    const fixture = await setup()
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const bookkeeper = fixture.actorFor(fixture.bookkeeperId, fixture.bookkeeperSubject)
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01')
    const created = await fixture.service.createJournalDraft(bookkeeper, fixture.companyId, {
      date: '2025-01-15',
      memo: 'Fictional first draft',
      expectedPeriodVersion: 1,
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })
    expect(created).toMatchObject({ status: 'draft', version: 1, periodKey: '2025-01' })
    await expect(fixture.service.validateJournalDraft(bookkeeper, fixture.companyId, created.id))
      .resolves.toMatchObject({ ok: true, version: 1 })

    const updated = await fixture.service.editJournalDraft(bookkeeper, fixture.companyId, created.id, {
      expectedVersion: 1,
      memo: 'Fictional corrected draft',
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })
    expect(updated).toMatchObject({ memo: 'Fictional corrected draft', status: 'draft', version: 2 })
    await expect(fixture.service.editJournalDraft(bookkeeper, fixture.companyId, created.id, {
      expectedVersion: 1,
      memo: 'Stale fictional edit',
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })).rejects.toMatchObject({ code: 'CONFLICT' })
    const history = await fixture.service.readJournalHistory(bookkeeper, fixture.companyId, { limit: 1 })
    expect(history.entries).toMatchObject([{ id: created.id, version: 2 }])
    expect(history.nextCursor).toBeNull()
    await expect(fixture.service.softDeleteJournalDraft(bookkeeper, fixture.companyId, created.id, 2, 'Fictional cleanup'))
      .resolves.toEqual({ id: created.id, status: 'deleted', version: 3 })
    await expect(fixture.service.readJournalHistory(bookkeeper, fixture.companyId))
      .resolves.toMatchObject({ entries: [], nextCursor: null })
    const audits = await fixture.admin.query(
      `SELECT action,previous_version,resulting_version FROM company_ledger_audit
       WHERE record_type='journal-entry' AND record_id=$1 ORDER BY resulting_version`,
      [created.id],
    )
    expect(audits.rows).toEqual([
      { action: 'journal.draft', previous_version: null, resulting_version: 1 },
      { action: 'journal.update', previous_version: 1, resulting_version: 2 },
      { action: 'journal.delete', previous_version: 2, resulting_version: 3 },
    ])
  })

  it('searches journal history across pages within the authorized company', async () => {
    const fixture = await setup()
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01')
    const create = (date: string, memo: string) => fixture.service.createJournalDraft(owner, fixture.companyId, {
      date, memo, expectedPeriodVersion: 1, lines: [
        { accountId: fixture.debitAccountId, debitCents: 10, creditCents: 0, memo: 'First fictional line' },
        { accountId: fixture.debitAccountId, debitCents: 20, creditCents: 0, memo: 'Second fictional line' },
        { accountId: fixture.creditAccountId, debitCents: 0, creditCents: 30, memo: 'Third fictional line' },
      ],
    })

    const older = await create('2025-01-10', 'Fictional travel % reimbursement')
    const newer = await create('2025-01-20', 'Fictional TRAVEL % purchase')
    await create('2025-01-25', 'Fictional other entry')
    const first = await fixture.service.readJournalHistory(owner, fixture.companyId, { search: ' travel % ', limit: 1 })
    expect(first.entries.map((entry) => entry.id)).toEqual([newer.id])
    expect(first.entries[0].lines.map((line) => [line.debitCents, line.creditCents, line.memo])).toEqual([
      [10, 0, 'First fictional line'], [20, 0, 'Second fictional line'], [0, 30, 'Third fictional line'],
    ])
    expect(first.nextCursor).not.toBeNull()
    const second = await fixture.service.readJournalHistory(owner, fixture.companyId, { search: 'travel %', limit: 1, before: first.nextCursor! })
    expect(second.entries.map((entry) => entry.id)).toEqual([older.id])
    expect(second.nextCursor).toBeNull()
    expect((await fixture.service.readJournalHistory(owner, fixture.companyId, { search: '2025-01-10' })).entries.map((entry) => entry.id)).toEqual([older.id])
    expect((await fixture.service.readJournalHistory(owner, fixture.companyId, { search: '_' })).entries).toEqual([])
    await expect(fixture.service.readJournalHistory(owner, randomUUID(), { search: 'travel' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(fixture.service.readJournalHistory(owner, fixture.companyId, { search: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(fixture.service.readJournalHistory(owner, fixture.companyId, { search: 'a\0b' })).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('upgrades an existing local draft without changing its lines or audit', async () => {
    const fixture = await setup(true, false)
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const id = randomUUID()
    const client = await fixture.app.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(fixture, fixture.companyId, fixture.ownerId, fixture.ownerSubject)])
      await client.query("INSERT INTO company_accounting_periods(firm_id,company_id,period_key,period_start,period_end,updated_by) VALUES($1,$2,'2025-01','2025-01-01','2025-01-31',$3)", [fixture.firmId, fixture.companyId, fixture.ownerId])
      await client.query("INSERT INTO company_ledger_audit(id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version) VALUES($1,$2,$3,'period','2025-01',$4,'period.create',NULL,1)", [randomUUID(), fixture.firmId, fixture.companyId, fixture.ownerId])
      await client.query("INSERT INTO company_journal_entries(firm_id,company_id,id,period_key,entry_date,memo,entry_kind,created_by,updated_by) VALUES($1,$2,$3,'2025-01','2025-01-15','Existing fictional draft','manual',$4,$4)", [fixture.firmId, fixture.companyId, id, fixture.ownerId])
      for (const [index, item] of lines(fixture.debitAccountId, fixture.creditAccountId).entries()) {
        await client.query('INSERT INTO company_journal_lines(firm_id,company_id,entry_id,line_id,line_number,account_id,debit_cents,credit_cents,memo) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [fixture.firmId, fixture.companyId, id, randomUUID(), index + 1, item.accountId, item.debitCents, item.creditCents, item.memo])
      }
      await client.query("INSERT INTO company_ledger_audit(id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version) VALUES($1,$2,$3,'journal-entry',$4,$5,'journal.draft',NULL,1)", [randomUUID(), fixture.firmId, fixture.companyId, id, fixture.ownerId])
      await client.query('COMMIT')
    } finally { client.release() }
    await expect(runMigrations(fixture.admin, [...migrations, localAccountingMigration, localJournalMigration, localJournalAuditMigration])).resolves.toEqual([14, 15])
    await expect(runMigrations(fixture.admin, [...migrations, localAccountingMigration, localJournalMigration, localJournalAuditMigration])).resolves.toEqual([])
    await fixture.admin.query(`GRANT SELECT, INSERT ON ledgerops_local_journal_validations TO ${pg.escapeIdentifier(fixture.role)}`)
    const result = await fixture.service.readJournalHistory(owner, fixture.companyId)
    expect(result.entries).toMatchObject([{ id, reference: null, memo: 'Existing fictional draft', version: 1, lines: lines(fixture.debitAccountId, fixture.creditAccountId) }])
    const audit = await fixture.service.readJournalAudit(owner, fixture.companyId)
    expect(audit.events).toMatchObject([{ recordId: id, action: 'journal.draft', resultingVersion: 1 }])
  })

  it('reserves references and moves drafts only between open periods with audit', async () => {
    const fixture = await setup(true)
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const viewer = fixture.actorFor(fixture.viewerId, fixture.viewerSubject)
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-03')
    const client = await fixture.app.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(fixture, fixture.companyId, fixture.ownerId, fixture.ownerSubject)])
      await client.query("UPDATE company_accounting_periods SET status='closed', transition_reason='Fictional close', updated_by=$3, version=version+1 WHERE firm_id=$1 AND company_id=$2 AND period_key='2025-03'", [fixture.firmId, fixture.companyId, fixture.ownerId])
      await client.query("INSERT INTO company_ledger_audit(id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version) VALUES($1,$2,$3,'period','2025-03',$4,'period.close',1,2)", [randomUUID(), fixture.firmId, fixture.companyId, fixture.ownerId])
      await client.query('COMMIT')
    } finally { client.release() }
    const draftLines = lines(fixture.debitAccountId, fixture.creditAccountId)
    const create = (reference: string) => fixture.service.createJournalDraft(owner, fixture.companyId, {
      date: '2025-01-15', reference, memo: 'Fictional reference test', expectedPeriodVersion: 1, lines: draftLines,
    })
    const created = await create('JE-0001')
    const privileges = await fixture.app.query("SELECT has_table_privilege(current_user, 'ledgerops_local_journal_references', 'SELECT,INSERT,UPDATE,DELETE') AS allowed")
    expect(privileges.rows[0].allowed).toBe(false)
    await expect(create('je-0001')).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(create('invalid reference')).rejects.toMatchObject({ code: 'INVALID' })
    const edit = { expectedVersion: 1, date: '2025-02-05', expectedPeriodVersion: 1, reference: 'JE-0002', memo: created.memo, lines: draftLines }
    await expect(fixture.service.editJournalDraft(viewer, fixture.companyId, created.id, edit)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(fixture.service.editJournalDraft(owner, fixture.companyId, created.id, { ...edit, date: '2025-02-30' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(fixture.service.editJournalDraft(owner, fixture.companyId, created.id, { ...edit, date: '2025-03-01' })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(fixture.service.editJournalDraft(owner, fixture.companyId, created.id, { ...edit, expectedPeriodVersion: 2 })).rejects.toMatchObject({ code: 'CONFLICT' })
    const direct = await fixture.app.connect()
    try {
      await direct.query('BEGIN')
      await direct.query('SELECT set_config($1,$2,true)', [COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(fixture, fixture.companyId, fixture.ownerId, fixture.ownerSubject)])
      await expect(direct.query("UPDATE company_journal_entries SET entry_date='2025-03-01', period_key='2025-03', version=version+1, updated_by=$4 WHERE firm_id=$1 AND company_id=$2 AND id=$3", [fixture.firmId, fixture.companyId, created.id, fixture.ownerId])).rejects.toMatchObject({ code: '23514' })
      await direct.query('ROLLBACK')
    } finally { direct.release() }
    const updated = await fixture.service.editJournalDraft(owner, fixture.companyId, created.id, edit)
    expect(updated).toMatchObject({ date: '2025-02-05', periodKey: '2025-02', reference: 'JE-0002', version: 2 })
    expect(updated.lines.map(({ accountId, debitCents, creditCents, memo }) => ({ accountId, debitCents, creditCents, memo }))).toEqual(draftLines)
    await expect(create('JE-0001')).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(fixture.service.editJournalDraft(owner, fixture.companyId, created.id, edit)).rejects.toMatchObject({ code: 'CONFLICT' })
    const history = await fixture.service.readJournalHistory(owner, fixture.companyId, { search: 'je-0002' })
    expect(history.entries).toMatchObject([{ id: created.id, reference: 'JE-0002', date: '2025-02-05' }])
    const audit = await fixture.admin.query("SELECT details FROM company_ledger_audit WHERE record_type='journal-entry' AND record_id=$1 AND action='journal.update'", [created.id])
    expect(audit.rows[0].details).toMatchObject({ previous: { date: '2025-01-15', reference: 'JE-0001' }, current: { date: '2025-02-05', reference: 'JE-0002' } })
    await fixture.service.softDeleteJournalDraft(owner, fixture.companyId, created.id, 2, 'Fictional verification')
    await expect(create('je-0002')).rejects.toMatchObject({ code: 'CONFLICT' })
    const otherCompany = randomUUID()
    await fixture.admin.query('INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3)', [otherCompany, fixture.firmId, 'Other fictional company'])
    await fixture.admin.query("INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')", [fixture.firmId, otherCompany, fixture.ownerId])
    const cash = await fixture.service.createAccount(owner, otherCompany, { code: '1000', name: 'Cash', description: '', accountClass: 'asset' })
    const equity = await fixture.service.createAccount(owner, otherCompany, { code: '3000', name: 'Equity', description: '', accountClass: 'equity' })
    await fixture.service.provisionPeriods(owner, otherCompany, '2025-01', '2025-01')
    await expect(fixture.service.createJournalDraft(owner, otherCompany, { date: '2025-01-15', reference: 'je-0002', memo: 'Other company draft', expectedPeriodVersion: 1, lines: lines(cash.id, equity.id) })).resolves.toMatchObject({ reference: 'je-0002' })
    const competing = await Promise.allSettled([create('JE-RACE'), create('je-race')])
    expect(competing.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(competing.filter((result) => result.status === 'rejected')).toHaveLength(1)
  })

  it('rejects unbalanced, invalid, stale-period, and cross-company draft commands', async () => {
    const fixture = await setup()
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const ungrantedCompanyId = randomUUID()
    await fixture.admin.query(
      'INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3)',
      [ungrantedCompanyId, fixture.firmId, 'Fictional ungranted company'],
    )
    await expect(fixture.service.listAccounts(owner, ungrantedCompanyId))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01')
    await expect(fixture.service.createJournalDraft(owner, fixture.companyId, {
      date: '2025-01-15',
      memo: 'Unbalanced',
      expectedPeriodVersion: 1,
      lines: [
        { accountId: fixture.debitAccountId, debitCents: 100, creditCents: 0 },
        { accountId: fixture.creditAccountId, debitCents: 0, creditCents: 99 },
      ],
    })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(fixture.service.createJournalDraft(owner, fixture.companyId, {
      date: '2025-01-15',
      memo: 'Stale period',
      expectedPeriodVersion: 2,
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(fixture.service.listAccounts(owner, randomUUID()))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(fixture.service.provisionPeriods(owner, fixture.companyId, '2026-02', '2025-01'))
      .rejects.toMatchObject({ code: 'INVALID' })
  })

  it('rejects revoked company grants and serializes concurrent edits', async () => {
    const fixture = await setup()
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const bookkeeper = fixture.actorFor(fixture.bookkeeperId, fixture.bookkeeperSubject)
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01')
    const draft = await fixture.service.createJournalDraft(bookkeeper, fixture.companyId, {
      date: '2025-01-15',
      memo: 'Fictional concurrent draft',
      expectedPeriodVersion: 1,
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })
    const updates = await Promise.allSettled([
      fixture.service.editJournalDraft(bookkeeper, fixture.companyId, draft.id, {
        expectedVersion: 1,
        memo: 'First fictional edit',
        lines: lines(fixture.debitAccountId, fixture.creditAccountId),
      }),
      fixture.service.editJournalDraft(bookkeeper, fixture.companyId, draft.id, {
        expectedVersion: 1,
        memo: 'Second fictional edit',
        lines: lines(fixture.debitAccountId, fixture.creditAccountId),
      }),
    ])
    expect(updates.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(updates.filter((result) => result.status === 'rejected')).toHaveLength(1)

    await fixture.admin.query(
      `UPDATE client_memberships SET status='revoked'
       WHERE firm_id=$1 AND client_id=$2 AND user_id=$3`,
      [fixture.firmId, fixture.companyId, fixture.bookkeeperId],
    )
    await expect(fixture.service.listAccounts(bookkeeper, fixture.companyId))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('forces direct SQL through signed, company-scoped RLS and rechecks revocation', async () => {
    const fixture = await setup()
    const otherCompanyId = randomUUID()
    const otherAccountId = randomUUID()
    await fixture.admin.query(
      'INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3)',
      [otherCompanyId, fixture.firmId, 'Fictional separate tenant'],
    )
    await fixture.admin.query(
      `INSERT INTO client_memberships(firm_id,client_id,user_id,status)
       VALUES($1,$2,$3,'active')`,
      [fixture.firmId, otherCompanyId, fixture.ownerId],
    )
    const otherSeed = await fixture.admin.connect()
    try {
      await otherSeed.query('BEGIN')
      await otherSeed.query(
        'SELECT set_config($1,$2,true)',
        [COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(
          fixture,
          otherCompanyId,
          fixture.ownerId,
          fixture.ownerSubject,
        )],
      )
      await otherSeed.query(
        `INSERT INTO company_ledger_accounts
         (firm_id,company_id,id,code,name,account_class,created_by,updated_by)
         VALUES($1,$2,$3,'1000','Fictional Separate Cash','asset',$4,$4)`,
        [fixture.firmId, otherCompanyId, otherAccountId, fixture.ownerId],
      )
      await otherSeed.query(
        `INSERT INTO company_ledger_audit
         (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
         VALUES($1,$2,$3,'account',$4,$5,'account.create',NULL,1)`,
        [randomUUID(), fixture.firmId, otherCompanyId, otherAccountId, fixture.ownerId],
      )
      await otherSeed.query('COMMIT')
    } catch (error) {
      await otherSeed.query('ROLLBACK')
      throw error
    } finally {
      otherSeed.release()
    }

    expect((await fixture.app.query(
      'SELECT company_id FROM company_ledger_accounts ORDER BY company_id',
    )).rows).toEqual([])

    const client = await fixture.app.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        'SELECT set_config($1,$2,true)',
        ['ledgerops.company_context', 'untrusted.client.supplied.context'],
      )
      expect((await client.query('SELECT company_id FROM company_ledger_accounts')).rows).toEqual([])
      await client.query(
        'SELECT set_config($1,$2,true)',
        ['ledgerops.company_context', databaseContext(
          fixture,
          fixture.companyId,
          fixture.ownerId,
          fixture.ownerSubject,
        )],
      )
      expect((await client.query(
        'SELECT company_id FROM company_ledger_accounts ORDER BY company_id',
      )).rows).toEqual([
        { company_id: fixture.companyId },
        { company_id: fixture.companyId },
      ])
      await client.query('COMMIT')

      await fixture.admin.query(
        `UPDATE client_memberships SET status='revoked'
         WHERE firm_id=$1 AND client_id=$2 AND user_id=$3`,
        [fixture.firmId, fixture.companyId, fixture.ownerId],
      )
      await client.query('BEGIN')
      await client.query(
        'SELECT set_config($1,$2,true)',
        ['ledgerops.company_context', databaseContext(
          fixture,
          fixture.companyId,
          fixture.ownerId,
          fixture.ownerSubject,
        )],
      )
      expect((await client.query(
        'SELECT company_id FROM company_ledger_accounts WHERE company_id=$1',
        [fixture.companyId],
      )).rows).toEqual([])
      await client.query('COMMIT')
    } finally {
      client.release()
    }
  })

  it('allows a signed owner direct SQL write only when it includes the required audit row', async () => {
    const fixture = await setup()
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    await expect(fixture.service.listAccounts(owner, fixture.companyId)).resolves.toHaveLength(2)
    const client = await fixture.app.connect()
    try {
      await client.query('BEGIN')
      await assertCompanyLedgerRuntimeRole(client)
      await client.query(
        'SELECT set_config($1,$2,true)',
        [COMPANY_LEDGER_CONTEXT_SETTING, databaseContext(
          fixture,
          fixture.companyId,
          fixture.ownerId,
          fixture.ownerSubject,
        )],
      )
      await client.query(
        `INSERT INTO company_ledger_settings(firm_id,company_id,created_by,updated_by)
         VALUES($1,$2,$3,$3)`,
        [fixture.firmId, fixture.companyId, fixture.ownerId],
      )
      await client.query(
        'SELECT version FROM company_ledger_settings WHERE firm_id=$1 AND company_id=$2 FOR UPDATE',
        [fixture.firmId, fixture.companyId],
      )
      await client.query(
        `INSERT INTO company_ledger_audit
         (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
         VALUES($1,$2,$3,'settings',$4,$5,'settings.create',NULL,1)`,
        [randomUUID(), fixture.firmId, fixture.companyId, fixture.companyId, fixture.ownerId],
      )
      await client.query(
        `INSERT INTO company_accounting_periods
         (firm_id,company_id,period_key,period_start,period_end,updated_by)
         VALUES($1,$2,'2025-01','2025-01-01','2025-01-31',$3)`,
        [fixture.firmId, fixture.companyId, fixture.ownerId],
      )
      await client.query(
        `INSERT INTO company_ledger_audit
         (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
         VALUES($1,$2,$3,'period','2025-01',$4,'period.create',NULL,1)`,
        [randomUUID(), fixture.firmId, fixture.companyId, fixture.ownerId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    expect((await fixture.admin.query(
      'SELECT fiscal_year_start_month,version FROM company_ledger_settings WHERE firm_id=$1 AND company_id=$2',
      [fixture.firmId, fixture.companyId],
    )).rows).toEqual([{ fiscal_year_start_month: 1, version: 1 }])
    expect((await fixture.admin.query(
      `SELECT action,resulting_version FROM company_ledger_audit
       WHERE firm_id=$1 AND company_id=$2 AND record_type='settings'`,
      [fixture.firmId, fixture.companyId],
    )).rows).toEqual([{ action: 'settings.create', resulting_version: 1 }])
    await expect(fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01'))
      .resolves.toHaveLength(1)
  })

  it('enforces viewer write denial and binds row/audit actors to the signed identity', async () => {
    const fixture = await setup()
    const client = await fixture.app.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        'SELECT set_config($1,$2,true)',
        ['ledgerops.company_context', databaseContext(
          fixture,
          fixture.companyId,
          fixture.viewerId,
          fixture.viewerSubject,
        )],
      )
      expect((await client.query('SELECT id FROM company_ledger_accounts')).rowCount).toBe(2)
      await expect(client.query(
        `INSERT INTO company_accounting_periods
         (firm_id,company_id,period_key,period_start,period_end,updated_by)
         VALUES($1,$2,'2026-03','2026-03-01','2026-03-31',$3)`,
        [fixture.firmId, fixture.companyId, fixture.viewerId],
      )).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK')

      await client.query('BEGIN')
      await client.query(
        'SELECT set_config($1,$2,true)',
        ['ledgerops.company_context', databaseContext(
          fixture,
          fixture.companyId,
          fixture.ownerId,
          fixture.ownerSubject,
        )],
      )
      await expect(client.query(
        `INSERT INTO company_accounting_periods
         (firm_id,company_id,period_key,period_start,period_end,updated_by)
         VALUES($1,$2,'2026-03','2026-03-01','2026-03-31',$3)`,
        [fixture.firmId, fixture.companyId, fixture.bookkeeperId],
      )).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK')
    } finally {
      client.release()
    }
  })

  it('prevents bookkeepers from changing owner-only ledger settings through direct SQL', async () => {
    const fixture = await setup()
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01')
    const client = await fixture.app.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        'SELECT set_config($1,$2,true)',
        ['ledgerops.company_context', databaseContext(
          fixture,
          fixture.companyId,
          fixture.bookkeeperId,
          fixture.bookkeeperSubject,
        )],
      )
      await expect(client.query(
        `UPDATE company_ledger_settings
         SET fiscal_year_start_month=7,updated_by=$3,version=version+1
         WHERE firm_id=$1 AND company_id=$2`,
        [fixture.firmId, fixture.companyId, fixture.bookkeeperId],
      )).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK')
    } finally {
      client.release()
    }
    const settings = await fixture.admin.query(
      'SELECT fiscal_year_start_month,version FROM company_ledger_settings WHERE firm_id=$1 AND company_id=$2',
      [fixture.firmId, fixture.companyId],
    )
    expect(settings.rows).toEqual([{ fiscal_year_start_month: 1, version: 1 }])
  })

  it('blocks posting through the application database role and prevents that role dropping the lockout', async () => {
    const fixture = await setup()
    const owner = fixture.actorFor(fixture.ownerId, fixture.ownerSubject)
    const roleClient = await fixture.app.connect()
    try {
      await expect(assertCompanyLedgerRuntimeRole(roleClient)).resolves.toBeUndefined()
    } finally {
      roleClient.release()
    }
    await expect(fixture.app.query(
      `UPDATE client_memberships SET status='revoked'
       WHERE firm_id=$1 AND client_id=$2 AND user_id=$3`,
      [fixture.firmId, fixture.companyId, fixture.ownerId],
    )).rejects.toMatchObject({ code: '42501' })
    await fixture.service.provisionPeriods(owner, fixture.companyId, '2025-01', '2025-01')
    const draft = await fixture.service.createJournalDraft(owner, fixture.companyId, {
      date: '2025-01-15',
      memo: 'Fictional locked draft',
      expectedPeriodVersion: 1,
      lines: lines(fixture.debitAccountId, fixture.creditAccountId),
    })
    const postingAttempt = await fixture.app.connect()
    try {
      await postingAttempt.query('BEGIN')
      await postingAttempt.query(
        'SELECT set_config($1,$2,true)',
        ['ledgerops.company_context', databaseContext(
          fixture,
          fixture.companyId,
          fixture.ownerId,
          fixture.ownerSubject,
        )],
      )
      await expect(postingAttempt.query(
        `UPDATE company_journal_entries
         SET status='posted',posted_by=$4,updated_by=$4,version=version+1
         WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
        [fixture.firmId, fixture.companyId, draft.id, fixture.ownerId],
      )).rejects.toMatchObject({ code: '23514', constraint: 'company_journal_posting_disabled' })
      await postingAttempt.query('ROLLBACK')
    } finally {
      postingAttempt.release()
    }
    await expect(fixture.app.query(
      'ALTER TABLE company_journal_entries DROP CONSTRAINT company_journal_posting_disabled',
    )).rejects.toMatchObject({ code: '42501' })
    await expect(fixture.app.query(
      'ALTER FUNCTION ledgerops_company_ledger_actor_guard() SECURITY INVOKER',
    )).rejects.toMatchObject({ code: '42501' })
    await expect(fixture.app.query(
      'INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,$3,$4)',
      [fixture.firmId, randomUUID(), 'owner', 'active'],
    )).rejects.toMatchObject({ code: '42501' })
    const unauditedWrite = await fixture.app.connect()
    try {
      await unauditedWrite.query('BEGIN')
      await unauditedWrite.query(
        'SELECT set_config($1,$2,true)',
        ['ledgerops.company_context', databaseContext(
          fixture,
          fixture.companyId,
          fixture.ownerId,
          fixture.ownerSubject,
        )],
      )
      await unauditedWrite.query(
        `INSERT INTO company_accounting_periods
         (firm_id,company_id,period_key,period_start,period_end,updated_by)
         VALUES($1,$2,'2026-03','2026-03-01','2026-03-31',$3)`,
        [fixture.firmId, fixture.companyId, fixture.ownerId],
      )
      await expect(unauditedWrite.query('COMMIT')).rejects.toMatchObject({ code: '23514' })
      await unauditedWrite.query('ROLLBACK')
    } finally {
      unauditedWrite.release()
    }
    await expect(fixture.service.readJournalHistory(owner, fixture.companyId))
      .resolves.toMatchObject({ entries: [{ id: draft.id, status: 'draft' }] })
  })
})
