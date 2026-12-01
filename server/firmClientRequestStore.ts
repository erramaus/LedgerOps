import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { CompanyAccessError, MemoryFirmStore, type FirmRole } from './firmStore.js'
import type { DocumentType } from './clientRequestStore.js'
import { isValidIsoDate } from '../shared/period.js'

/** Internal context must be constructed from an authenticated server session, never a request body. */
export type CompanyContext = { firmId: string; clientId: string; userId: string; requireOwner?: true }
export type FirmRequestStatus = 'Draft' | 'Sent' | 'Waiting for Client' | 'Client Responded' | 'Completed' | 'Needs Follow-Up'
export type FirmRequest = { id: string; firmId: string; clientId: string; question: string; status: FirmRequestStatus; version: number; createdAt: string; updatedAt: string }
export type FirmDocument = { id: string; requestId: string; requestVersion: number; name: string; type: DocumentType; date?: string; createdAt: string }
export type FirmMessage = { id: string; requestId: string; requestVersion: number; message: string; actorId: string; documentIds: string[]; createdAt: string }
export type FirmActivity = { id: string; requestId: string; requestVersion: number; kind: 'created' | FirmRequestChange['kind']; actorId: string; snapshot: FirmRequest; createdAt: string }
export type FirmRequestDetails = { request: FirmRequest; documents: FirmDocument[]; messages: FirmMessage[]; activity: FirmActivity[] }
export type FirmRequestChange =
  | { kind: 'status-changed'; status: FirmRequestStatus }
  | { kind: 'document-added'; name: string; type: DocumentType; date?: string }
  | { kind: 'message-added'; message: string; documentIds: string[] }

export interface FirmClientRequestStore {
  readonly durable: boolean
  list(context: CompanyContext): Promise<FirmRequest[]>
  get(context: CompanyContext, id: string): Promise<FirmRequestDetails | null>
  create(context: CompanyContext, question: string): Promise<FirmRequestDetails>
  change(context: CompanyContext, id: string, version: number, change: FirmRequestChange): Promise<FirmRequestDetails | null>
  close(): Promise<void>
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const statuses: readonly FirmRequestStatus[] = ['Draft', 'Sent', 'Waiting for Client', 'Client Responded', 'Completed', 'Needs Follow-Up']
const documentTypes: readonly DocumentType[] = ['Receipt', 'Bank Statement', 'Credit Card Statement', 'Vendor Invoice', 'Customer Invoice', 'Tax Document', 'Other Supporting Document']
function validId(id: string) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid UUID.')
}
function validateContext(context: CompanyContext) {
  validId(context.firmId); validId(context.clientId); validId(context.userId)
}
function text(value: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Invalid text.')
  return value.trim()
}
function validateChange(change: FirmRequestChange) {
  if (!change || typeof change !== 'object') throw new Error('Invalid change.')
  if (change.kind === 'status-changed') {
    if (!statuses.includes(change.status)) throw new Error('Invalid request status.')
    if (change.status === 'Completed') throw new Error('Request completion is not supported by this foundation.')
  } else if (change.kind === 'document-added') {
    text(change.name, 500)
    if (!documentTypes.includes(change.type) || (change.date !== undefined && !isValidIsoDate(change.date))) throw new Error('Invalid document metadata.')
  }
  else if (change.kind === 'message-added') {
    text(change.message, 4000)
    if (!Array.isArray(change.documentIds) || change.documentIds.length > 20 || new Set(change.documentIds).size !== change.documentIds.length) throw new Error('Invalid document IDs.')
    change.documentIds.forEach(validId)
  } else throw new Error('Invalid change.')
}
function validateVersion(version: number) {
  if (!Number.isSafeInteger(version) || version < 1 || version >= 2147483647) throw new Error('Invalid version.')
}
function activity(request: FirmRequest, actorId: string, kind: FirmActivity['kind']): FirmActivity {
  return { id: randomUUID(), requestId: request.id, requestVersion: request.version, kind, actorId, snapshot: structuredClone(request), createdAt: request.updatedAt }
}
const now = () => new Date().toISOString()

export class MemoryFirmClientRequestStore implements FirmClientRequestStore {
  readonly durable = false
  private records = new Map<string, FirmRequestDetails>()
  constructor(private readonly firms: MemoryFirmStore) {}
  private access<T>(context: CompanyContext, write: boolean, work: () => T): T {
    validateContext(context)
    return this.firms.withClientAccess(context.firmId, context.clientId, context.userId, write, work, context.requireOwner === true)
  }
  async list(context: CompanyContext) {
    return this.access(context, false, () => structuredClone([...this.records.values()].map((item) => item.request).filter((item) => item.firmId === context.firmId && item.clientId === context.clientId)))
  }
  async get(context: CompanyContext, id: string) {
    validId(id)
    return this.access(context, false, () => {
      const item = this.records.get(id)
      return item && item.request.firmId === context.firmId && item.request.clientId === context.clientId ? structuredClone(item) : null
    })
  }
  async create(context: CompanyContext, question: string) {
    const value = text(question, 4000)
    return this.access(context, true, () => {
      const at = now()
      const request: FirmRequest = { id: randomUUID(), firmId: context.firmId, clientId: context.clientId, question: value, status: 'Draft', version: 1, createdAt: at, updatedAt: at }
      if (this.records.has(request.id)) throw new Error('Duplicate request ID.')
      const result = { request, documents: [], messages: [], activity: [activity(request, context.userId, 'created')] }
      this.records.set(request.id, structuredClone(result))
      return structuredClone(result)
    })
  }
  async change(context: CompanyContext, id: string, version: number, change: FirmRequestChange) {
    validId(id); validateVersion(version); validateChange(change)
    return this.access(context, true, () => {
      const original = this.records.get(id)
      if (!original || original.request.firmId !== context.firmId || original.request.clientId !== context.clientId || original.request.version !== version) return null
      if (change.kind === 'message-added' && change.documentIds.some((doc) => !original.documents.some((item) => item.id === doc))) return null
      const result = structuredClone(original)
      const request = result.request
      request.version += 1
      request.updatedAt = now()
      if (change.kind === 'status-changed') request.status = change.status
      if (change.kind === 'document-added') result.documents.push({ id: randomUUID(), requestId: id, requestVersion: request.version, name: text(change.name, 500), type: change.type, date: change.date, createdAt: request.updatedAt })
      if (change.kind === 'message-added') result.messages.push({ id: randomUUID(), requestId: id, requestVersion: request.version, message: text(change.message, 4000), actorId: context.userId, documentIds: [...change.documentIds].sort(), createdAt: request.updatedAt })
      result.activity.push(activity(request, context.userId, change.kind))
      this.records.set(id, result)
      return structuredClone(result)
    })
  }
  async close() {}
}

type RequestRow = { id: string; firm_id: string; client_id: string; question: string; status: FirmRequestStatus; version: number; created_at: Date; updated_at: Date }
const date = (value: Date) => new Date(value).toISOString()
const fromRow = (row: RequestRow): FirmRequest => ({ id: row.id, firmId: row.firm_id, clientId: row.client_id, question: row.question, status: row.status, version: row.version, createdAt: date(row.created_at), updatedAt: date(row.updated_at) })

export class PostgresFirmClientRequestStore implements FirmClientRequestStore {
  readonly durable = true
  private pool: pg.Pool
  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl })
    this.pool.on('error', () => console.error('[firm requests] idle database connection error; details suppressed.'))
  }
  private async access<T>(context: CompanyContext, write: boolean, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    validateContext(context)
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const membership = await client.query<{ role: FirmRole }>(
        `SELECT fm.role FROM firm_memberships fm
         JOIN client_memberships cm ON cm.firm_id=fm.firm_id AND cm.user_id=fm.user_id
         JOIN firm_clients fc ON fc.firm_id=cm.firm_id AND fc.id=cm.client_id
         WHERE fm.firm_id=$1 AND cm.client_id=$2 AND fm.user_id=$3 AND fm.status='active' AND cm.status='active' AND (NOT $4::boolean OR NOT fc.archived)
         FOR SHARE OF fm, cm, fc`, [context.firmId, context.clientId, context.userId, write])
      const role = membership.rows[0]?.role
      if (!role || (context.requireOwner && role !== 'owner') || (write && role === 'client_viewer')) throw new CompanyAccessError()
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Firm request transaction failed and rollback was not confirmed.')
      }
      throw error
    } finally { client.release() }
  }
  private async details(client: pg.PoolClient, request: FirmRequest): Promise<FirmRequestDetails> {
    const args = [request.firmId, request.clientId, request.id]
    const documents = await client.query<{ id: string; request_id: string; request_version: number; name: string; document_type: DocumentType; document_date: string | null; created_at: Date }>(
      'SELECT id,request_id,request_version,name,document_type,document_date::text,created_at FROM firm_request_documents WHERE firm_id=$1 AND client_id=$2 AND request_id=$3 ORDER BY request_version,id', args)
    const messages = await client.query<{ id: string; request_id: string; request_version: number; message: string; actor_id: string; created_at: Date; document_ids: string[] }>(
      `SELECT m.id,m.request_id,m.request_version,m.message,m.actor_id,m.created_at,
       ARRAY(SELECT d.document_id FROM firm_request_message_documents d WHERE d.firm_id=m.firm_id AND d.client_id=m.client_id AND d.request_id=m.request_id AND d.message_id=m.id ORDER BY d.document_id) AS document_ids
       FROM firm_request_messages m WHERE m.firm_id=$1 AND m.client_id=$2 AND m.request_id=$3 ORDER BY m.request_version,m.id`, args)
    const events = await client.query<{ id: string; request_id: string; request_version: number; kind: FirmActivity['kind']; actor_id: string; snapshot: FirmRequest; created_at: Date }>(
      'SELECT id,request_id,request_version,kind,actor_id,snapshot,created_at FROM firm_request_activity WHERE firm_id=$1 AND client_id=$2 AND request_id=$3 ORDER BY request_version', args)
    return {
      request,
      documents: documents.rows.map((r) => ({ id: r.id, requestId: r.request_id, requestVersion: r.request_version, name: r.name, type: r.document_type, date: r.document_date ?? undefined, createdAt: date(r.created_at) })),
      messages: messages.rows.map((r) => ({ id: r.id, requestId: r.request_id, requestVersion: r.request_version, message: r.message, actorId: r.actor_id, documentIds: r.document_ids, createdAt: date(r.created_at) })),
      activity: events.rows.map((r) => ({ id: r.id, requestId: r.request_id, requestVersion: r.request_version, kind: r.kind, actorId: r.actor_id, snapshot: r.snapshot, createdAt: date(r.created_at) })),
    }
  }
  private async writeActivity(client: pg.PoolClient, context: CompanyContext, request: FirmRequest, kind: FirmActivity['kind']) {
    await client.query('INSERT INTO firm_request_activity (id,firm_id,client_id,request_id,request_version,kind,actor_id,snapshot,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [randomUUID(), context.firmId, context.clientId, request.id, request.version, kind, context.userId, JSON.stringify(request), request.updatedAt])
  }
  async list(context: CompanyContext) {
    return this.access(context, false, async (client) => (await client.query<RequestRow>('SELECT * FROM firm_client_requests WHERE firm_id=$1 AND client_id=$2 ORDER BY created_at,id', [context.firmId, context.clientId])).rows.map(fromRow))
  }
  async get(context: CompanyContext, id: string) {
    validId(id)
    return this.access(context, false, async (client) => {
      const found = await client.query<RequestRow>('SELECT * FROM firm_client_requests WHERE firm_id=$1 AND client_id=$2 AND id=$3 FOR SHARE', [context.firmId, context.clientId, id])
      return found.rows[0] ? this.details(client, fromRow(found.rows[0])) : null
    })
  }
  async create(context: CompanyContext, question: string) {
    const value = text(question, 4000)
    return this.access(context, true, async (client) => {
      const found = await client.query<RequestRow>("INSERT INTO firm_client_requests (id,firm_id,client_id,question,status,version) VALUES ($1,$2,$3,$4,'Draft',1) RETURNING *", [randomUUID(), context.firmId, context.clientId, value])
      const request = fromRow(found.rows[0])
      await this.writeActivity(client, context, request, 'created')
      return this.details(client, request)
    })
  }
  async change(context: CompanyContext, id: string, version: number, change: FirmRequestChange) {
    validId(id); validateVersion(version); validateChange(change)
    return this.access(context, true, async (client) => {
      const found = await client.query<RequestRow>('SELECT * FROM firm_client_requests WHERE firm_id=$1 AND client_id=$2 AND id=$3 AND version=$4 FOR UPDATE', [context.firmId, context.clientId, id, version])
      if (!found.rows[0]) return null
      if (change.kind === 'message-added' && change.documentIds.length) {
        const docs = await client.query('SELECT id FROM firm_request_documents WHERE firm_id=$1 AND client_id=$2 AND request_id=$3 AND id=ANY($4::uuid[])', [context.firmId, context.clientId, id, change.documentIds])
        if (docs.rowCount !== change.documentIds.length) return null
      }
      const updated = await client.query<RequestRow>('UPDATE firm_client_requests SET version=version+1,status=$4,updated_at=now() WHERE firm_id=$1 AND client_id=$2 AND id=$3 RETURNING *', [context.firmId, context.clientId, id, change.kind === 'status-changed' ? change.status : found.rows[0].status])
      const request = fromRow(updated.rows[0])
      if (change.kind === 'document-added') await client.query('INSERT INTO firm_request_documents (id,firm_id,client_id,request_id,request_version,name,document_type,document_date,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [randomUUID(), context.firmId, context.clientId, id, request.version, text(change.name, 500), change.type, change.date ?? null, request.updatedAt])
      if (change.kind === 'message-added') {
        const messageId = randomUUID()
        await client.query('INSERT INTO firm_request_messages (id,firm_id,client_id,request_id,request_version,message,actor_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [messageId, context.firmId, context.clientId, id, request.version, text(change.message, 4000), context.userId, request.updatedAt])
        for (const documentId of change.documentIds) await client.query('INSERT INTO firm_request_message_documents (firm_id,client_id,request_id,message_id,document_id) VALUES ($1,$2,$3,$4,$5)', [context.firmId, context.clientId, id, messageId, documentId])
      }
      await this.writeActivity(client, context, request, change.kind)
      return this.details(client, request)
    })
  }
  async close() { await this.pool.end() }
}
