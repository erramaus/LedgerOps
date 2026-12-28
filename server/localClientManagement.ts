import { randomUUID } from 'node:crypto'
import express, { type Request, type Response } from 'express'
import pg from 'pg'
import { companyLedgerActorFromSession, CompanyLedgerServiceError, type CompanyLedgerActor, type PostgresCompanyLedgerService } from './companyLedgerService.js'

export type LocalAccountingSoftware = 'quickbooks_online' | 'xero' | 'other' | 'none'
export type LocalClientProfile = {
  id: string
  firmId: string
  name: string
  contactName: string
  email: string
  phone: string
  businessType: string
  notes: string
  accountingSoftware: LocalAccountingSoftware
  archived: boolean
  version: number
}
export type LocalClientDetails = Omit<LocalClientProfile, 'id' | 'firmId' | 'archived' | 'version'>
export type LocalClientContext = { firmId: string; userId: string }

export class LocalClientManagementError extends Error {
  constructor(readonly code: 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'ACCOUNT_TYPE' | 'UNAVAILABLE') {
    super('Local client management operation failed.')
  }
}

export interface LocalClientManagementStore {
  readonly durable: boolean
  list(context: LocalClientContext): Promise<{ accountType: 'business' | 'bookkeeper' | null; clients: LocalClientProfile[] }>
  get(context: LocalClientContext, id: string): Promise<LocalClientProfile>
  create(context: LocalClientContext, details: LocalClientDetails): Promise<LocalClientProfile>
  update(context: LocalClientContext, id: string, version: number, details: LocalClientDetails | { archive: true }): Promise<LocalClientProfile>
  close?(): Promise<void>
}

type ClientRow = {
  id: string
  firmId: string
  name: string
  contactName: string
  email: string
  phone: string
  businessType: string
  notes: string
  accountingSoftware: LocalAccountingSoftware
  archived: boolean
  version: number
}

const clientColumns = (alias = '') => `${alias}id, ${alias}firm_id AS "firmId", ${alias}name,
  ${alias}contact_name AS "contactName", ${alias}email, ${alias}phone,
  ${alias}business_type AS "businessType", ${alias}notes,
  ${alias}accounting_software AS "accountingSoftware", ${alias}archived, ${alias}version`
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const softwareValues: LocalAccountingSoftware[] = ['quickbooks_online', 'xero', 'other', 'none']

export class PostgresLocalClientManagementStore implements LocalClientManagementStore {
  readonly durable = true
  private readonly pool: pg.Pool

  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 3 })
    this.pool.on('error', () => console.error('[local clients] idle database connection error; details suppressed.'))
  }

  async close() {
    await this.pool.end()
  }

  async verifyRole() {
    const result = await this.pool.query<{
      role: string
      superuser: boolean
      bypassRls: boolean
      createRole: boolean
      createDb: boolean
      canMutateFirms: boolean
      canMutateUsers: boolean
      canMutateFirmMemberships: boolean
      canDeleteClientMemberships: boolean
      canDeleteClients: boolean
      canMutateLedger: boolean
      canCreateSchemaObjects: boolean
    }>(`SELECT current_user AS role, r.rolsuper AS "superuser", r.rolbypassrls AS "bypassRls",
        r.rolcreaterole AS "createRole", r.rolcreatedb AS "createDb",
        EXISTS (SELECT 1 FROM unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER']) p
          WHERE has_table_privilege(current_user, 'firms', p)) AS "canMutateFirms",
        EXISTS (SELECT 1 FROM unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER']) p
          WHERE has_table_privilege(current_user, 'firm_users', p)) AS "canMutateUsers",
        EXISTS (SELECT 1 FROM unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER']) p
          WHERE has_table_privilege(current_user, 'firm_memberships', p)) AS "canMutateFirmMemberships",
        EXISTS (SELECT 1 FROM unnest(ARRAY['UPDATE','DELETE','TRUNCATE','TRIGGER']) p
          WHERE has_table_privilege(current_user, 'client_memberships', p)) AS "canDeleteClientMemberships",
        EXISTS (SELECT 1 FROM unnest(ARRAY['DELETE','TRUNCATE','TRIGGER']) p
          WHERE has_table_privilege(current_user, 'firm_clients', p)) AS "canDeleteClients",
        EXISTS (
          SELECT 1 FROM (VALUES
            ('company_ledger_settings','INSERT'),('company_ledger_settings','UPDATE'),('company_ledger_settings','DELETE'),('company_ledger_settings','TRUNCATE'),('company_ledger_settings','TRIGGER'),
            ('company_ledger_accounts','INSERT'),('company_ledger_accounts','UPDATE'),('company_ledger_accounts','DELETE'),('company_ledger_accounts','TRUNCATE'),('company_ledger_accounts','TRIGGER'),
            ('company_accounting_periods','INSERT'),('company_accounting_periods','UPDATE'),('company_accounting_periods','DELETE'),('company_accounting_periods','TRUNCATE'),('company_accounting_periods','TRIGGER'),
            ('company_journal_entries','INSERT'),('company_journal_entries','UPDATE'),('company_journal_entries','DELETE'),('company_journal_entries','TRUNCATE'),('company_journal_entries','TRIGGER'),
            ('company_journal_lines','INSERT'),('company_journal_lines','UPDATE'),('company_journal_lines','DELETE'),('company_journal_lines','TRUNCATE'),('company_journal_lines','TRIGGER'),
            ('company_transaction_references','INSERT'),('company_transaction_references','UPDATE'),('company_transaction_references','DELETE'),('company_transaction_references','TRUNCATE'),('company_transaction_references','TRIGGER'),
            ('company_ledger_audit','INSERT'),('company_ledger_audit','UPDATE'),('company_ledger_audit','DELETE'),('company_ledger_audit','TRUNCATE'),('company_ledger_audit','TRIGGER')
          ) AS privilege(table_name, privilege_name)
          WHERE has_table_privilege(current_user, privilege.table_name, privilege.privilege_name)
        ) AS "canMutateLedger",
        has_schema_privilege(current_user, current_schema(), 'CREATE') AS "canCreateSchemaObjects"
      FROM pg_roles r WHERE r.rolname = current_user`)
    const role = result.rows[0]
    if (!role || !/^ledgerops_management_[a-f0-9]{12}$/.test(role.role)
      || role.superuser || role.bypassRls || role.createRole || role.createDb
      || role.canMutateFirms || role.canMutateUsers || role.canMutateFirmMemberships
      || role.canDeleteClientMemberships || role.canDeleteClients || role.canMutateLedger || role.canCreateSchemaObjects
      || !await this.pool.query(`SELECT has_table_privilege(current_user, 'firm_clients', 'SELECT')
        AND has_column_privilege(current_user, 'firm_clients', 'id', 'INSERT')
        AND has_column_privilege(current_user, 'firm_clients', 'name', 'INSERT')
        AND has_column_privilege(current_user, 'firm_clients', 'accounting_software', 'INSERT')
        AND has_column_privilege(current_user, 'firm_clients', 'name', 'UPDATE')
        AND has_column_privilege(current_user, 'firm_clients', 'archived', 'UPDATE')
        AND has_column_privilege(current_user, 'firm_clients', 'version', 'UPDATE')
        AND has_column_privilege(current_user, 'firms', 'account_type', 'UPDATE')
        AND has_table_privilege(current_user, 'client_memberships', 'SELECT')
        AND has_table_privilege(current_user, 'client_memberships', 'INSERT') AS allowed`)
        .then((value) => value.rows[0]?.allowed === true)) {
      throw new Error('Local client management requires its restricted database role.')
    }
  }

  private async owner(client: pg.PoolClient, context: LocalClientContext) {
    if (!uuid.test(context.firmId) || !uuid.test(context.userId)) throw new LocalClientManagementError('FORBIDDEN')
    const result = await client.query<{ role: string; status: string }>(
      `SELECT role, status FROM firm_memberships WHERE firm_id=$1 AND user_id=$2`,
      [context.firmId, context.userId],
    )
    if (result.rows[0]?.role !== 'owner' || result.rows[0]?.status !== 'active') throw new LocalClientManagementError('FORBIDDEN')
  }

  private async transact<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const value = await work(client)
      await client.query('COMMIT')
      return value
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Local client transaction failed and rollback was not confirmed.')
      }
      if (error instanceof LocalClientManagementError) throw error
      if (error && typeof error === 'object' && 'code' in error && ['23505', '23514'].includes(String(error.code))) {
        throw new LocalClientManagementError('CONFLICT')
      }
      throw error
    } finally {
      client.release()
    }
  }

  async list(context: LocalClientContext) {
    return this.transact(async (client) => {
      await this.owner(client, context)
      const firm = await client.query<{ accountType: 'business' | 'bookkeeper' | null }>(
        'SELECT account_type AS "accountType" FROM firms WHERE id=$1',
        [context.firmId],
      )
      if (!firm.rowCount) throw new LocalClientManagementError('FORBIDDEN')
      const result = await client.query<ClientRow>(
        `SELECT ${clientColumns('c.')} FROM firm_clients c
         JOIN client_memberships m ON m.firm_id=c.firm_id AND m.client_id=c.id AND m.user_id=$2 AND m.status='active'
         WHERE c.firm_id=$1 ORDER BY c.archived, lower(c.name), c.id`,
        [context.firmId, context.userId],
      )
      return { accountType: firm.rows[0].accountType, clients: result.rows }
    })
  }

  async get(context: LocalClientContext, id: string) {
    if (!uuid.test(id)) throw new LocalClientManagementError('NOT_FOUND')
    return this.transact(async (client) => {
      await this.owner(client, context)
      const result = await client.query<ClientRow>(
        `SELECT ${clientColumns('c.')} FROM firm_clients c
         JOIN client_memberships m ON m.firm_id=c.firm_id AND m.client_id=c.id AND m.user_id=$3 AND m.status='active'
         WHERE c.firm_id=$1 AND c.id=$2`,
        [context.firmId, id, context.userId],
      )
      if (!result.rowCount) throw new LocalClientManagementError('NOT_FOUND')
      return result.rows[0]
    })
  }

  async create(context: LocalClientContext, details: LocalClientDetails) {
    return this.transact(async (client) => {
      await this.owner(client, context)
      const firm = await client.query<{ accountType: string | null }>(
        'SELECT account_type AS "accountType" FROM firms WHERE id=$1',
        [context.firmId],
      )
      if (!firm.rowCount) throw new LocalClientManagementError('FORBIDDEN')
      if (firm.rows[0].accountType !== 'bookkeeper') throw new LocalClientManagementError('ACCOUNT_TYPE')
      const id = randomUUID()
      const result = await client.query<ClientRow>(
        `INSERT INTO firm_clients
         (id,firm_id,name,contact_name,email,phone,business_type,notes,accounting_software)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${clientColumns()}`,
        [id, context.firmId, details.name.trim(), details.contactName.trim(), details.email.trim(),
          details.phone.trim(), details.businessType.trim(), details.notes.trim(), details.accountingSoftware],
      )
      await client.query(
        "INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')",
        [context.firmId, id, context.userId],
      )
      return result.rows[0]
    })
  }

  async update(context: LocalClientContext, id: string, version: number, change: LocalClientDetails | { archive: true }) {
    if (!uuid.test(id)) throw new LocalClientManagementError('NOT_FOUND')
    return this.transact(async (client) => {
      await this.owner(client, context)
      const current = await client.query<ClientRow>(
        `SELECT ${clientColumns('c.')} FROM firm_clients c
         JOIN client_memberships m ON m.firm_id=c.firm_id AND m.client_id=c.id AND m.user_id=$3 AND m.status='active'
         WHERE c.firm_id=$1 AND c.id=$2 FOR UPDATE OF c`,
        [context.firmId, id, context.userId],
      )
      if (!current.rowCount) throw new LocalClientManagementError('NOT_FOUND')
      if (current.rows[0].archived || current.rows[0].version !== version) throw new LocalClientManagementError('CONFLICT')
      if ('archive' in change) {
        const result = await client.query<ClientRow>(
          `UPDATE firm_clients SET archived=true,version=version+1
           WHERE firm_id=$1 AND id=$2 RETURNING ${clientColumns()}`,
          [context.firmId, id],
        )
        return result.rows[0]
      }
      const result = await client.query<ClientRow>(
        `UPDATE firm_clients SET name=$4,contact_name=$5,email=$6,phone=$7,business_type=$8,
         notes=$9,accounting_software=$10,version=version+1
         WHERE firm_id=$1 AND id=$2 AND version=$3 RETURNING ${clientColumns()}`,
        [context.firmId, id, version, change.name.trim(), change.contactName.trim(), change.email.trim(),
          change.phone.trim(), change.businessType.trim(), change.notes.trim(), change.accountingSoftware],
      )
      if (!result.rowCount) throw new LocalClientManagementError('CONFLICT')
      return result.rows[0]
    })
  }
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const exactKeys = (value: Record<string, unknown>, expected: string[]) => Object.keys(value).length === expected.length && Object.keys(value).every((key) => expected.includes(key))
const validText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value)
const validName = (value: unknown) => typeof value === 'string' && validText(value, 200) && value.trim().length > 0
const validVersion = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < 2147483647

function validDetails(value: unknown): value is LocalClientDetails {
  if (!object(value) || !exactKeys(value, ['name', 'contactName', 'email', 'phone', 'businessType', 'notes', 'accountingSoftware'])) return false
  const accountingSoftware = value.accountingSoftware
  return validName(value.name) && validText(value.contactName, 200)
    && validText(value.email, 254) && (!value.email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email))
    && validText(value.phone, 64) && validText(value.businessType, 100) && validText(value.notes, 2000)
    && typeof accountingSoftware === 'string' && softwareValues.some((item) => item === accountingSoftware)
}

function context(request: Request): LocalClientContext | null {
  const binding = request.session?.ownerIdentity
  if (!request.session?.user || !binding || !uuid.test(binding.firmId) || !uuid.test(binding.userId)) return null
  return { firmId: binding.firmId, userId: binding.userId }
}

function sendError(response: Response, error: unknown) {
  if (error instanceof CompanyLedgerServiceError) {
    const status = error.code === 'FORBIDDEN' ? 403 : error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 503
    return response.status(status).json({ error: error.message })
  }
  if (error instanceof LocalClientManagementError) {
    const status = error.code === 'FORBIDDEN' ? 403 : error.code === 'NOT_FOUND' ? 404
      : error.code === 'CONFLICT' ? 409 : error.code === 'ACCOUNT_TYPE' ? 409 : 503
    const message = error.code === 'ACCOUNT_TYPE'
      ? 'This firm is configured for one business company. Multi-client onboarding requires a Bookkeeper workspace.'
      : error.code === 'CONFLICT' ? 'The client changed or conflicts with current state.'
        : error.code === 'FORBIDDEN' ? 'Client management access was denied.'
          : error.code === 'NOT_FOUND' ? 'The client was not found.' : 'Local client management is unavailable.'
    return response.status(status).json({ error: message })
  }
  console.error('[local clients] request failed; details suppressed.')
  return response.status(503).json({ error: 'Local client management is unavailable.' })
}

function periodKey(date: Date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

async function initializeBooks(store: LocalClientManagementStore, service: Pick<PostgresCompanyLedgerService, 'provisionPeriods'>, actor: CompanyLedgerActor, contextValue: LocalClientContext, companyId: string, now: Date) {
  const profile = await store.get(contextValue, companyId)
  if (profile.archived) throw new LocalClientManagementError('CONFLICT')
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 12, 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 24, 1))
  await service.provisionPeriods(actor, companyId, periodKey(start), periodKey(end))
}

export function createLocalClientManagementRouter(
  store: LocalClientManagementStore,
  service: Pick<PostgresCompanyLedgerService, 'provisionPeriods'>,
  now: () => Date = () => new Date(),
) {
  const router = express.Router()
  router.get('/', async (request, response) => {
    const current = context(request)
    if (!current) return void response.status(403).json({ error: 'Client management access was denied.' })
    try {
      response.json({ durable: store.durable, ...await store.list(current) })
    } catch (error) { sendError(response, error) }
  })
  router.post('/', async (request, response) => {
    const current = context(request)
    if (!current) return void response.status(403).json({ error: 'Client management access was denied.' })
    if (!validDetails(request.body)) return void response.status(400).json({ error: 'Enter valid client details.' })
    try {
      const client = await store.create(current, request.body)
      try {
        await initializeBooks(store, service, companyLedgerActorFromSession(request.session), current, client.id, now())
      } catch (error) {
        console.error('[local clients] client saved but books initialization failed; details suppressed.')
        return void response.status(503).json({
          code: 'BOOKS_INITIALIZATION_FAILED',
          error: 'The client was saved, but books could not be initialized. Retry setup without creating another client.',
          client,
        })
      }
      response.status(201).json({ client, booksReady: true })
    } catch (error) { sendError(response, error) }
  })
  router.post('/:id/initialize', async (request, response) => {
    const current = context(request)
    if (!current) return void response.status(403).json({ error: 'Client management access was denied.' })
    if (!object(request.body) || Object.keys(request.body).length) return void response.status(400).json({ error: 'Invalid setup request.' })
    try {
      await initializeBooks(store, service, companyLedgerActorFromSession(request.session), current, request.params.id, now())
      response.json({ booksReady: true })
    } catch (error) { sendError(response, error) }
  })
  router.patch('/:id', async (request, response) => {
    const current = context(request)
    if (!current) return void response.status(403).json({ error: 'Client management access was denied.' })
    const body = request.body
    if (!object(body)) return void response.status(400).json({ error: 'Enter valid client details.' })
    const expectedVersion = body.expectedVersion
    if (!validVersion(expectedVersion)
      || !exactKeys(body, ['name', 'contactName', 'email', 'phone', 'businessType', 'notes', 'accountingSoftware', 'expectedVersion'])) {
      return void response.status(400).json({ error: 'Enter valid client details.' })
    }
    const details = {
      name: body.name, contactName: body.contactName, email: body.email, phone: body.phone,
      businessType: body.businessType, notes: body.notes, accountingSoftware: body.accountingSoftware,
    }
    if (!validDetails(details)) {
      return void response.status(400).json({ error: 'Enter valid client details.' })
    }
    try {
      response.json({ client: await store.update(current, request.params.id, expectedVersion, details) })
    } catch (error) { sendError(response, error) }
  })
  router.post('/:id/archive', async (request, response) => {
    const current = context(request)
    if (!current) return void response.status(403).json({ error: 'Client management access was denied.' })
    const body = request.body
    if (!object(body)) return void response.status(400).json({ error: 'Invalid client version.' })
    const expectedVersion = body.expectedVersion
    if (!exactKeys(body, ['expectedVersion']) || !validVersion(expectedVersion)) {
      return void response.status(400).json({ error: 'Invalid client version.' })
    }
    try {
      response.json({ client: await store.update(current, request.params.id, expectedVersion, { archive: true }) })
    } catch (error) { sendError(response, error) }
  })
  return router
}
