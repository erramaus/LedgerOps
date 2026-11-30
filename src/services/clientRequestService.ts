import { apiFetch } from './apiClient'
import type {
  DocumentActivity,
  DocumentInput,
  RequestDetails,
  RequestInput,
  RequestScope,
  RequestStatus,
  StandaloneDocument,
  StoredMessage,
  StoredRequest,
} from '../../server/clientRequestStore'

export class ClientRequestApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isVersion = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const timestamp = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value))
const optionalText = (value: unknown) => value === undefined || typeof value === 'string'
const documentTypes = ['Receipt', 'Bank Statement', 'Credit Card Statement', 'Vendor Invoice', 'Customer Invoice', 'Tax Document', 'Other Supporting Document']
function validDocument(value: Record<string, unknown>) {
  return typeof value.name === 'string' && documentTypes.includes(String(value.type))
    && ['date', 'fixtureId', 'vendor', 'amount', 'notes', 'relatedTransactionId', 'relatedTransaction', 'relatedAmount', 'matchedTransactionId']
      .every((key) => optionalText(value[key]))
    && (value.reviewStatus === undefined || ['Pending Review', 'Approved', 'Rejected'].includes(String(value.reviewStatus)))
    && (value.matchStatus === undefined || ['Unmatched', 'Suggested', 'Matched'].includes(String(value.matchStatus)))
}
const inScope = (value: unknown, scope: RequestScope): value is Record<string, unknown> =>
  isObject(value) && value.source === scope.source && value.clientId === scope.clientId
const root = (scope: RequestScope) => `/api/client-requests/${scope.source}/${encodeURIComponent(scope.clientId)}`
const body = (method: string, value: object): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
})

async function request(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await apiFetch(path, init)
  let result: unknown
  try {
    result = await response.json()
  } catch {
    throw new ClientRequestApiError('The client request server returned an invalid response.', response.status)
  }
  if (!isObject(result)) throw new ClientRequestApiError('The client request server returned an invalid response.', response.status)
  if (!response.ok) throw new ClientRequestApiError(typeof result.error === 'string' ? result.error : 'Client request failed.', response.status)
  if (typeof result.durable !== 'boolean') throw new ClientRequestApiError('The client request server did not confirm storage.')
  return result
}

function confirmRequest(value: unknown, scope: RequestScope, id?: string, version?: number): StoredRequest {
  if (!inScope(value, scope) || typeof value.id !== 'string' || !value.id || !isVersion(value.version)
    || (id !== undefined && value.id !== id) || (version !== undefined && value.version !== version)
    || typeof value.question !== 'string'
    || !['Draft', 'Sent', 'Waiting for Client', 'Client Responded', 'Completed', 'Needs Follow-Up'].includes(String(value.status))
    || !['Missing Receipt', 'Transaction Question', 'Statement Request', 'Invoice Request', 'Custom Question'].includes(String(value.requestType))
    || !['High', 'Medium', 'Low'].includes(String(value.priority))
    || !timestamp(value.createdAt) || !timestamp(value.updatedAt)
    || !['relatedTransactionId', 'relatedTransaction', 'relatedAmount', 'quickBooksId', 'transactionType', 'payee', 'transactionDate', 'amount', 'currentCategory', 'responseCategory']
      .every((key) => optionalText(value[key]))
    || (value.requestedDocumentType !== undefined && !documentTypes.includes(String(value.requestedDocumentType)))
    || (value.dueDate !== undefined && (typeof value.dueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.dueDate)))) {
    throw new ClientRequestApiError('The server did not confirm the requested client record.')
  }
  return value as StoredRequest
}

function confirmDetails(result: Record<string, unknown>, scope: RequestScope, id?: string, version?: number): RequestDetails {
  const confirmed = confirmRequest(result.request, scope, id, version)
  const validItems = (items: unknown): items is Array<Record<string, unknown>> =>
    Array.isArray(items) && items.every((item) => inScope(item, scope) && item.requestId === confirmed.id && typeof item.id === 'string')
  if (!validItems(result.messages) || !validItems(result.documents) || !validItems(result.activity)) {
    throw new ClientRequestApiError('The server returned invalid client request details.')
  }
  if (result.messages.some((item) => !isVersion(item.requestVersion) || !timestamp(item.createdAt)
    || !['Bookkeeper', 'Recorded Client', 'Simulated Client'].includes(String(item.sender))
    || typeof item.message !== 'string' || !Array.isArray(item.documentIds) || item.documentIds.some((id) => typeof id !== 'string'))
    || result.documents.some((item) => !isVersion(item.requestVersion) || !timestamp(item.createdAt) || !validDocument(item))) {
    throw new ClientRequestApiError('The server returned invalid client request details.')
  }
  return { request: confirmed, messages: result.messages as RequestDetails['messages'], documents: result.documents as RequestDetails['documents'], activity: result.activity as RequestDetails['activity'] }
}

function confirmDocument(value: unknown, scope: RequestScope, id?: string, version?: number): StandaloneDocument {
  if (!inScope(value, scope) || typeof value.id !== 'string' || !value.id || !isVersion(value.version)
    || (id !== undefined && value.id !== id) || (version !== undefined && value.version !== version)
    || !validDocument(value)
    || !timestamp(value.createdAt) || !timestamp(value.updatedAt)) {
    throw new ClientRequestApiError('The server did not confirm the document metadata.')
  }
  return value as StandaloneDocument
}

export function confirmCreatedRequest(record: StoredRequest, input: RequestInput, status: 'Draft' | 'Sent' | 'Waiting for Client', version = 1) {
  if (record.version !== version || record.status !== status || record.question !== input.question.trim()
    || record.requestType !== input.requestType || record.priority !== input.priority
    || (Object.keys(input) as Array<keyof RequestInput>).some((key) => key !== 'question' && record[key] !== input[key])) {
    throw new ClientRequestApiError('The server did not confirm the requested fields or the request changed. Reload and review it.')
  }
}

export const clientRequestService = {
  async list(scope: RequestScope) {
    const result = await request(`${root(scope)}/requests`)
    if (!Array.isArray(result.requests)) throw new ClientRequestApiError('The server returned an invalid request list.')
    return { durable: result.durable === true, requests: result.requests.map((item) => confirmRequest(item, scope)) }
  },
  async get(scope: RequestScope, id: string) {
    return confirmDetails(await request(`${root(scope)}/requests/${encodeURIComponent(id)}`), scope, id)
  },
  async create(scope: RequestScope, input: RequestInput, status: 'Draft' | 'Sent' | 'Waiting for Client') {
    const details = confirmDetails(await request(`${root(scope)}/requests`, body('POST', { ...input, status })), scope, undefined, 1)
    confirmCreatedRequest(details.request, input, status)
    return details
  },
  async setStatus(scope: RequestScope, id: string, version: number, status: Exclude<RequestStatus, 'Client Responded'>) {
    const details = confirmDetails(await request(`${root(scope)}/requests/${encodeURIComponent(id)}/status`, body('PATCH', { expectedVersion: version, status })), scope, id, version + 1)
    if (details.request.status !== status) throw new ClientRequestApiError('The server did not confirm the requested status.')
    return details
  },
  async addMessage(scope: RequestScope, id: string, version: number, input: { sender: StoredMessage['sender']; message: string; documentIds?: string[]; responseCategory?: string }) {
    const details = confirmDetails(await request(`${root(scope)}/requests/${encodeURIComponent(id)}/messages`, body('POST', { ...input, expectedVersion: version })), scope, id, version + 1)
    const saved = details.messages.find((message) => message.requestVersion === version + 1)
    const documentIds = input.documentIds ?? []
    if (!saved || saved.sender !== input.sender || saved.message !== input.message.trim()
      || !Array.isArray(saved.documentIds) || saved.documentIds.length !== documentIds.length
      || saved.documentIds.some((documentId, index) => documentId !== documentIds[index])
      || details.request.status !== (input.sender === 'Bookkeeper' ? 'Waiting for Client' : 'Client Responded')
      || (input.responseCategory !== undefined && details.request.responseCategory !== input.responseCategory.trim())) {
      throw new ClientRequestApiError('The server did not confirm the requested message.')
    }
    return details
  },
  async addDocument(scope: RequestScope, id: string, version: number, input: DocumentInput) {
    return confirmDetails(await request(`${root(scope)}/requests/${encodeURIComponent(id)}/documents`, body('POST', { ...input, expectedVersion: version })), scope, id, version + 1)
  },
  async updateDocument(scope: RequestScope, id: string, documentId: string, version: number, input: DocumentInput) {
    return confirmDetails(await request(`${root(scope)}/requests/${encodeURIComponent(id)}/documents/${encodeURIComponent(documentId)}`, body('PUT', { ...input, expectedVersion: version })), scope, id, version + 1)
  },
  async listDocuments(scope: RequestScope) {
    const result = await request(`${root(scope)}/documents`)
    if (!Array.isArray(result.documents)) throw new ClientRequestApiError('The server returned invalid document metadata.')
    return { durable: result.durable === true, documents: result.documents.map((item) => confirmDocument(item, scope)) }
  },
  async createDocument(scope: RequestScope, input: DocumentInput) {
    const result = await request(`${root(scope)}/documents`, body('POST', input))
    return confirmDocument(result.document, scope, undefined, 1)
  },
  async updateStandaloneDocument(scope: RequestScope, id: string, version: number, input: DocumentInput) {
    const result = await request(`${root(scope)}/documents/${encodeURIComponent(id)}`, body('PUT', { ...input, expectedVersion: version }))
    return confirmDocument(result.document, scope, id, version + 1)
  },
  async documentHistory(scope: RequestScope, id: string) {
    const result = await request(`${root(scope)}/documents/${encodeURIComponent(id)}/activity`)
    if (!Array.isArray(result.activity) || result.activity.some((event) => !inScope(event, scope) || event.documentId !== id)) {
      throw new ClientRequestApiError('The server returned invalid document activity.')
    }
    return result.activity as DocumentActivity[]
  },
}
