import crypto from 'node:crypto'
import pg from 'pg'

export type RequestSource = 'demo' | 'quickbooks'
export type RequestScope = { source: RequestSource; clientId: string }
export type RequestStatus = 'Draft' | 'Sent' | 'Waiting for Client' | 'Client Responded' | 'Completed' | 'Needs Follow-Up'
export type RequestInput = {
  requestType: 'Missing Receipt' | 'Transaction Question' | 'Statement Request' | 'Invoice Request' | 'Custom Question'
  question: string
  dueDate?: string
  priority: 'High' | 'Medium' | 'Low'
  relatedTransactionId?: string
  relatedTransaction?: string
  relatedAmount?: string
  requestedDocumentType?: DocumentType
  quickBooksId?: string
  transactionType?: string
  payee?: string
  transactionDate?: string
  amount?: string
  currentCategory?: string
}
export type DocumentType = 'Receipt' | 'Bank Statement' | 'Credit Card Statement' | 'Vendor Invoice' | 'Customer Invoice' | 'Tax Document' | 'Other Supporting Document'
export type DocumentInput = {
  name: string
  type: DocumentType
  date?: string
  fixtureId?: string
  vendor?: string
  amount?: string
  notes?: string
  relatedTransactionId?: string
  relatedTransaction?: string
  relatedAmount?: string
  reviewStatus?: 'Pending Review' | 'Approved' | 'Rejected'
  matchStatus?: 'Unmatched' | 'Suggested' | 'Matched'
  matchedTransactionId?: string
}
export type RequestActor = { actorId?: string; actor?: string }
export type StoredRequest = RequestInput & RequestScope & { id: string; status: RequestStatus; version: number; responseCategory?: string; createdAt: string; updatedAt: string }
export type StoredMessage = RequestScope & RequestActor & { id: string; requestId: string; requestVersion: number; sender: 'Bookkeeper' | 'Simulated Client' | 'Recorded Client'; message: string; documentIds: string[]; createdAt: string }
export type StoredDocument = DocumentInput & RequestScope & { id: string; requestId: string; requestVersion: number; createdAt: string }
export type StandaloneDocument = DocumentInput & RequestScope & { id: string; version: number; createdAt: string; updatedAt: string }
export type DocumentActivity = RequestScope & RequestActor & { id: string; documentId: string; documentVersion: number; snapshot: StandaloneDocument; createdAt: string }
export type RequestActivity = RequestScope & RequestActor & { id: string; requestId: string; requestVersion: number; kind: 'created' | RequestChange['kind']; snapshot: StoredRequest; detail?: RequestChange; createdAt: string }
export type RequestDetails = { request: StoredRequest; messages: StoredMessage[]; documents: StoredDocument[]; activity: RequestActivity[] }
export type RequestChange =
  | { kind: 'status-changed'; status: RequestStatus }
  | { kind: 'message-added'; sender: StoredMessage['sender']; message: string; documentIds?: string[]; responseCategory?: string }
  | { kind: 'document-added'; document: DocumentInput }
  | { kind: 'document-updated'; documentId: string; document: DocumentInput }
export interface ClientRequestStore {
  readonly durable: boolean
  list(scope: RequestScope): Promise<StoredRequest[]>
  get(scope: RequestScope, id: string): Promise<RequestDetails | null>
  create(scope: RequestScope, input: RequestInput, status: 'Draft' | 'Sent' | 'Waiting for Client', actor: RequestActor): Promise<RequestDetails>
  change(scope: RequestScope, id: string, version: number, change: RequestChange, actor: RequestActor): Promise<RequestDetails | null>
  listDocuments(scope: RequestScope): Promise<StandaloneDocument[]>
  documentHistory(scope: RequestScope, id: string): Promise<DocumentActivity[] | null>
  saveDocument(scope: RequestScope, input: DocumentInput, actor: RequestActor, update?: { id: string; version: number }): Promise<StandaloneDocument | null>
}

const sameScope = (item: RequestScope, scope: RequestScope) => item.source === scope.source && item.clientId === scope.clientId
const timestamp = () => new Date().toISOString()
const createRequest = (scope: RequestScope, input: RequestInput, status: StoredRequest['status']): StoredRequest => {
  const at = timestamp()
  return { ...input, ...scope, status, id: crypto.randomUUID(), version: 1, createdAt: at, updatedAt: at }
}
const activityFor = (request: StoredRequest, kind: RequestActivity['kind'], actor: RequestActor, detail?: RequestChange): RequestActivity => ({
  id: crypto.randomUUID(), source: request.source, clientId: request.clientId, requestId: request.id,
  requestVersion: request.version, kind, snapshot: structuredClone(request), detail: structuredClone(detail), ...actor, createdAt: request.updatedAt,
})
function applyChange(request: StoredRequest, change: RequestChange): StoredRequest {
  const status = change.kind === 'status-changed' ? change.status
    : change.kind === 'message-added' ? (change.sender !== 'Bookkeeper' ? 'Client Responded' : 'Waiting for Client')
      : request.status
  return { ...request, ...(change.kind === 'message-added' && change.responseCategory ? { responseCategory: change.responseCategory } : {}), status, version: request.version + 1, updatedAt: timestamp() }
}
function blocksReceiptCompletion(request: StoredRequest, change: RequestChange) {
  return change.kind === 'status-changed' && change.status === 'Completed'
    && (request.requestType === 'Missing Receipt' || request.requestedDocumentType === 'Receipt')
}
function messageFor(request: StoredRequest, change: Extract<RequestChange, { kind: 'message-added' }>, actor: RequestActor): StoredMessage {
  return { id: crypto.randomUUID(), source: request.source, clientId: request.clientId, requestId: request.id,
    requestVersion: request.version, sender: change.sender, message: change.message, documentIds: change.documentIds ?? [], ...actor, createdAt: request.updatedAt }
}
function documentFor(request: StoredRequest, input: DocumentInput): StoredDocument {
  return { ...input, id: crypto.randomUUID(), source: request.source, clientId: request.clientId,
    requestId: request.id, requestVersion: request.version, createdAt: request.updatedAt }
}

export class MemoryClientRequestStore implements ClientRequestStore {
  readonly durable = false
  private records: RequestDetails[] = []
  private documents: StandaloneDocument[] = []
  private documentEvents: DocumentActivity[] = []
  async list(scope: RequestScope) { return structuredClone(this.records.filter((item) => sameScope(item.request, scope)).map((item) => item.request)) }
  async get(scope: RequestScope, id: string) { return structuredClone(this.records.find((item) => item.request.id === id && sameScope(item.request, scope)) ?? null) }
  async create(scope: RequestScope, input: RequestInput, status: 'Draft' | 'Sent' | 'Waiting for Client', actor: RequestActor) {
    const request = createRequest(scope, input, status)
    const details = { request, messages: [], documents: [], activity: [activityFor(request, 'created', actor)] }
    this.records.push(structuredClone(details))
    return structuredClone(details)
  }
  async change(scope: RequestScope, id: string, version: number, change: RequestChange, actor: RequestActor) {
    const details = this.records.find((item) => item.request.id === id && sameScope(item.request, scope) && item.request.version === version)
    if (!details) return null
    if (blocksReceiptCompletion(details.request, change)) return null
    if (change.kind === 'message-added' && change.documentIds?.some((id) => !details.documents.some((document) => document.id === id))) return null
    const documentIndex = change.kind === 'document-updated' ? details.documents.findIndex((document) => document.id === change.documentId) : -1
    if (change.kind === 'document-updated' && documentIndex < 0) return null
    const request = applyChange(details.request, change)
    details.request = request
    if (change.kind === 'message-added') details.messages.push(messageFor(request, change, actor))
    if (change.kind === 'document-added') details.documents.push(documentFor(request, change.document))
    if (change.kind === 'document-updated') {
      const previous = details.documents[documentIndex]
      details.documents[documentIndex] = { ...change.document, id: previous.id, source: previous.source, clientId: previous.clientId, requestId: previous.requestId, requestVersion: request.version, createdAt: previous.createdAt }
    }
    details.activity.push(activityFor(request, change.kind, actor, change))
    return structuredClone(details)
  }
  async listDocuments(scope: RequestScope) { return structuredClone(this.documents.filter((item) => sameScope(item, scope))) }
  async documentHistory(scope: RequestScope, id: string) {
    if (!this.documents.some((item) => item.id === id && sameScope(item, scope))) return null
    return structuredClone(this.documentEvents.filter((item) => item.documentId === id && sameScope(item, scope)))
  }
  async saveDocument(scope: RequestScope, input: DocumentInput, actor: RequestActor, update?: { id: string; version: number }) {
    const index = update ? this.documents.findIndex((item) => item.id === update.id && sameScope(item, scope) && item.version === update.version) : -1
    if (update && index < 0) return null
    const at = timestamp()
    const previous = this.documents[index]
    const document: StandaloneDocument = { ...input, ...scope, id: previous?.id ?? crypto.randomUUID(), version: previous ? previous.version + 1 : 1, createdAt: previous?.createdAt ?? at, updatedAt: at }
    if (previous) this.documents[index] = structuredClone(document)
    else this.documents.push(structuredClone(document))
    this.documentEvents.push({ ...scope, ...actor, id: crypto.randomUUID(), documentId: document.id, documentVersion: document.version, snapshot: structuredClone(document), createdAt: at })
    return structuredClone(document)
  }
}

type RequestRow = { id: string; source: RequestSource; client_id: string; status: RequestStatus; version: number; data: RequestInput & { responseCategory?: string }; created_at: Date; updated_at: Date }
type MessageRow = { id: string; request_id: string; source: RequestSource; client_id: string; request_version: number; sender: StoredMessage['sender']; message: string; document_ids: string[]; actor_id: string | null; actor_label: string | null; created_at: Date }
type DocumentRow = { id: string; request_id: string; source: RequestSource; client_id: string; request_version: number; data: DocumentInput; created_at: Date }
type ActivityRow = { id: string; request_id: string; source: RequestSource; client_id: string; request_version: number; kind: RequestActivity['kind']; snapshot: StoredRequest; detail: RequestChange | null; actor_id: string | null; actor_label: string | null; created_at: Date }
type StandaloneRow = { id: string; source: RequestSource; client_id: string; version: number; data: DocumentInput; created_at: Date; updated_at: Date }
type DocumentActivityRow = { id: string; document_id: string; source: RequestSource; client_id: string; document_version: number; snapshot: StandaloneDocument; actor_id: string | null; actor_label: string | null; created_at: Date }
const date = (value: Date) => new Date(value).toISOString()
const fromRequest = (row: RequestRow): StoredRequest => ({ ...row.data, id: row.id, source: row.source, clientId: row.client_id, status: row.status, version: row.version, createdAt: date(row.created_at), updatedAt: date(row.updated_at) })
const fromMessage = (row: MessageRow): StoredMessage => ({ id: row.id, requestId: row.request_id, source: row.source, clientId: row.client_id, requestVersion: row.request_version, sender: row.sender, message: row.message, documentIds: row.document_ids, actorId: row.actor_id ?? undefined, actor: row.actor_label ?? undefined, createdAt: date(row.created_at) })
const fromDocument = (row: DocumentRow): StoredDocument => ({ ...row.data, id: row.id, requestId: row.request_id, source: row.source, clientId: row.client_id, requestVersion: row.request_version, createdAt: date(row.created_at) })
const fromActivity = (row: ActivityRow): RequestActivity => ({ id: row.id, requestId: row.request_id, source: row.source, clientId: row.client_id, requestVersion: row.request_version, kind: row.kind, snapshot: row.snapshot, detail: row.detail ?? undefined, actorId: row.actor_id ?? undefined, actor: row.actor_label ?? undefined, createdAt: date(row.created_at) })
const fromStandalone = (row: StandaloneRow): StandaloneDocument => ({ ...row.data, id: row.id, source: row.source, clientId: row.client_id, version: row.version, createdAt: date(row.created_at), updatedAt: date(row.updated_at) })
const fromDocumentActivity = (row: DocumentActivityRow): DocumentActivity => ({ id: row.id, documentId: row.document_id, source: row.source, clientId: row.client_id, documentVersion: row.document_version, snapshot: row.snapshot, actorId: row.actor_id ?? undefined, actor: row.actor_label ?? undefined, createdAt: date(row.created_at) })

export class PostgresClientRequestStore implements ClientRequestStore {
  readonly durable = true
  private pool: pg.Pool
  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl })
    this.pool.on('error', (error) => console.error('[client requests] idle connection error:', error.message))
  }
  private async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Client request write failed and rollback was not confirmed.') }
      throw error
    } finally { client.release() }
  }
  private async details(client: pg.PoolClient, request: StoredRequest): Promise<RequestDetails> {
    const args = [request.id, request.source, request.clientId]
    const messages = await client.query<MessageRow>('SELECT * FROM client_request_messages WHERE request_id=$1 AND source=$2 AND client_id=$3 ORDER BY request_version', args)
    const documents = await client.query<DocumentRow>('SELECT * FROM client_request_documents WHERE request_id=$1 AND source=$2 AND client_id=$3 ORDER BY request_version', args)
    const activity = await client.query<ActivityRow>('SELECT * FROM client_request_activity WHERE request_id=$1 AND source=$2 AND client_id=$3 ORDER BY request_version', args)
    return { request, messages: messages.rows.map(fromMessage), documents: documents.rows.map(fromDocument), activity: activity.rows.map(fromActivity) }
  }
  private async writeActivity(client: pg.PoolClient, event: RequestActivity) {
    await client.query(`INSERT INTO client_request_activity
      (id,request_id,source,client_id,request_version,kind,snapshot,detail,actor_id,actor_label,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [event.id, event.requestId, event.source, event.clientId, event.requestVersion, event.kind, JSON.stringify(event.snapshot), event.detail ? JSON.stringify(event.detail) : null, event.actorId ?? null, event.actor ?? null, event.createdAt])
  }
  async list(scope: RequestScope) {
    const result = await this.pool.query<RequestRow>('SELECT * FROM client_requests WHERE source=$1 AND client_id=$2 ORDER BY created_at, id', [scope.source, scope.clientId])
    return result.rows.map(fromRequest)
  }
  async get(scope: RequestScope, id: string) {
    return this.transaction(async (client) => {
      const found = await client.query<RequestRow>('SELECT * FROM client_requests WHERE id=$1 AND source=$2 AND client_id=$3 FOR SHARE', [id, scope.source, scope.clientId])
      return found.rows[0] ? this.details(client, fromRequest(found.rows[0])) : null
    })
  }
  async create(scope: RequestScope, input: RequestInput, status: 'Draft' | 'Sent' | 'Waiting for Client', actor: RequestActor) {
    return this.transaction(async (client) => {
      const request = createRequest(scope, input, status)
      await client.query(`INSERT INTO client_requests (id,source,client_id,status,version,data,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [request.id, request.source, request.clientId, request.status, request.version, JSON.stringify(input), request.createdAt, request.updatedAt])
      const activity = activityFor(request, 'created', actor)
      await this.writeActivity(client, activity)
      return { request, messages: [], documents: [], activity: [activity] }
    })
  }
  async change(scope: RequestScope, id: string, version: number, change: RequestChange, actor: RequestActor) {
    return this.transaction(async (client) => {
      const found = await client.query<RequestRow>('SELECT * FROM client_requests WHERE id=$1 AND source=$2 AND client_id=$3 AND version=$4 FOR UPDATE', [id, scope.source, scope.clientId, version])
      if (!found.rows[0]) return null
      if (blocksReceiptCompletion(fromRequest(found.rows[0]), change)) return null
      if (change.kind === 'message-added' && change.documentIds?.length) {
        const documents = await client.query('SELECT id FROM client_request_documents WHERE id=ANY($1::uuid[]) AND request_id=$2 AND source=$3 AND client_id=$4', [change.documentIds, id, scope.source, scope.clientId])
        if (documents.rowCount !== change.documentIds.length) return null
      }
      if (change.kind === 'document-updated') {
        const document = await client.query('SELECT id FROM client_request_documents WHERE id=$1 AND request_id=$2 AND source=$3 AND client_id=$4', [change.documentId, id, scope.source, scope.clientId])
        if (!document.rowCount) return null
      }
      const request = applyChange(fromRequest(found.rows[0]), change)
      await client.query('UPDATE client_requests SET status=$2, version=$3, updated_at=$4, data=$5 WHERE id=$1', [id, request.status, request.version, request.updatedAt, JSON.stringify(request)])
      if (change.kind === 'message-added') {
        const message = messageFor(request, change, actor)
        await client.query(`INSERT INTO client_request_messages (id,request_id,source,client_id,request_version,sender,message,document_ids,actor_id,actor_label,created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [message.id, id, scope.source, scope.clientId, request.version, message.sender, message.message, JSON.stringify(message.documentIds), message.actorId ?? null, message.actor ?? null, message.createdAt])
      }
      if (change.kind === 'document-added') {
        const document = documentFor(request, change.document)
        await client.query(`INSERT INTO client_request_documents (id,request_id,source,client_id,request_version,data,created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [document.id, id, scope.source, scope.clientId, request.version, JSON.stringify(change.document), document.createdAt])
      }
      if (change.kind === 'document-updated') {
        await client.query('UPDATE client_request_documents SET request_version=$2, data=$3 WHERE id=$1', [change.documentId, request.version, JSON.stringify(change.document)])
      }
      await this.writeActivity(client, activityFor(request, change.kind, actor, change))
      return this.details(client, request)
    })
  }
  async listDocuments(scope: RequestScope) {
    const result = await this.pool.query<StandaloneRow>('SELECT * FROM client_documents WHERE source=$1 AND client_id=$2 ORDER BY created_at,id', [scope.source, scope.clientId])
    return result.rows.map(fromStandalone)
  }
  async documentHistory(scope: RequestScope, id: string) {
    return this.transaction(async (client) => {
      const found = await client.query('SELECT id FROM client_documents WHERE id=$1 AND source=$2 AND client_id=$3 FOR SHARE', [id, scope.source, scope.clientId])
      if (!found.rowCount) return null
      const history = await client.query<DocumentActivityRow>('SELECT * FROM client_document_activity WHERE document_id=$1 AND source=$2 AND client_id=$3 ORDER BY document_version', [id, scope.source, scope.clientId])
      return history.rows.map(fromDocumentActivity)
    })
  }
  async saveDocument(scope: RequestScope, input: DocumentInput, actor: RequestActor, update?: { id: string; version: number }) {
    return this.transaction(async (client) => {
      let previous: StandaloneDocument | undefined
      if (update) {
        const found = await client.query<StandaloneRow>('SELECT * FROM client_documents WHERE id=$1 AND source=$2 AND client_id=$3 AND version=$4 FOR UPDATE', [update.id, scope.source, scope.clientId, update.version])
        if (!found.rows[0]) return null
        previous = fromStandalone(found.rows[0])
      }
      const at = timestamp()
      const document: StandaloneDocument = { ...input, ...scope, id: previous?.id ?? crypto.randomUUID(), version: previous ? previous.version + 1 : 1, createdAt: previous?.createdAt ?? at, updatedAt: at }
      if (previous) {
        await client.query('UPDATE client_documents SET version=$2,data=$3,updated_at=$4 WHERE id=$1', [document.id, document.version, JSON.stringify(input), at])
      } else {
        await client.query('INSERT INTO client_documents (id,source,client_id,version,data,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [document.id, scope.source, scope.clientId, document.version, JSON.stringify(input), at, at])
      }
      await client.query(`INSERT INTO client_document_activity (id,document_id,source,client_id,document_version,snapshot,actor_id,actor_label,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [crypto.randomUUID(), document.id, scope.source, scope.clientId, document.version, JSON.stringify(document), actor.actorId ?? null, actor.actor ?? null, at])
      return document
    })
  }
  async close() { await this.pool.end() }
}
