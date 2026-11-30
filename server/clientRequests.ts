import express, { type Request, type Response } from 'express'
import { DEMO_CLIENT_ID } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS } from '../shared/demoCompanyBooks.js'
import { isValidIsoDate } from '../shared/period.js'
import type { ClientRequestStore, DocumentInput, DocumentType, RequestActor, RequestChange, RequestInput, RequestSource, RequestStatus } from './clientRequestStore.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max
const optional = (value: unknown, max: number): value is string | undefined => value === undefined || text(value, max)
const dates = (value: unknown): value is string | undefined => value === undefined || (typeof value === 'string' && isValidIsoDate(value))
const documentTypes: readonly DocumentType[] = ['Receipt', 'Bank Statement', 'Credit Card Statement', 'Vendor Invoice', 'Customer Invoice', 'Tax Document', 'Other Supporting Document']
const documentType = (value: unknown): value is DocumentType => typeof value === 'string' && documentTypes.some((type) => type === value)
const status = (value: unknown): value is RequestStatus => value === 'Draft' || value === 'Sent' || value === 'Waiting for Client' || value === 'Client Responded' || value === 'Completed' || value === 'Needs Follow-Up'

export function validateClientRequest(value: unknown): RequestInput | null {
  if (!object(value)) return null
  const { requestType, question, dueDate, priority, relatedTransactionId, relatedTransaction, relatedAmount,
    requestedDocumentType, quickBooksId, transactionType, payee, transactionDate, amount, currentCategory } = value
  if ((requestType !== 'Missing Receipt' && requestType !== 'Transaction Question' && requestType !== 'Statement Request'
      && requestType !== 'Invoice Request' && requestType !== 'Custom Question')
    || !text(question, 4000) || !dates(dueDate) || (priority !== 'High' && priority !== 'Medium' && priority !== 'Low')
    || !optional(relatedTransactionId, 200) || !optional(relatedTransaction, 500) || !optional(relatedAmount, 100)
    || (requestedDocumentType !== undefined && !documentType(requestedDocumentType))
    || !optional(quickBooksId, 200) || !optional(transactionType, 100) || !optional(payee, 500)
    || !dates(transactionDate) || !optional(amount, 100) || !optional(currentCategory, 200)) return null
  return { requestType, question: question.trim(), dueDate, priority, relatedTransactionId, relatedTransaction, relatedAmount,
    requestedDocumentType, quickBooksId, transactionType, payee, transactionDate, amount, currentCategory }
}
function validateDocument(value: unknown): DocumentInput | null {
  if (!object(value)) return null
  const { name, type, date, fixtureId, vendor, amount, notes, relatedTransactionId, relatedTransaction, relatedAmount, reviewStatus, matchStatus, matchedTransactionId } = value
  if (!text(name, 500) || !documentType(type) || !dates(date) || !optional(fixtureId, 200)
    || !optional(vendor, 500) || !optional(amount, 100) || !optional(notes, 4000)
    || !optional(relatedTransactionId, 200) || !optional(relatedTransaction, 500) || !optional(relatedAmount, 100)
    || (reviewStatus !== undefined && reviewStatus !== 'Pending Review' && reviewStatus !== 'Approved' && reviewStatus !== 'Rejected')
    || (matchStatus !== undefined && matchStatus !== 'Unmatched' && matchStatus !== 'Suggested' && matchStatus !== 'Matched')
    || !optional(matchedTransactionId, 200)
    || (matchStatus === 'Matched' && !matchedTransactionId)
    || (matchedTransactionId !== undefined && matchStatus !== 'Matched')
    || Object.keys(value).some((key) => !['name', 'type', 'date', 'fixtureId', 'vendor', 'amount', 'notes', 'relatedTransactionId', 'relatedTransaction', 'relatedAmount', 'reviewStatus', 'matchStatus', 'matchedTransactionId', 'expectedVersion'].includes(key))) return null
  return { name: name.trim(), type, date, fixtureId, vendor, amount, notes, relatedTransactionId, relatedTransaction, relatedAmount, reviewStatus, matchStatus, matchedTransactionId }
}

export function createClientRequestRouter(source: RequestSource, store: ClientRequestStore) {
  const router = express.Router()
  const guard = (handler: (request: Request, response: Response) => Promise<void>): express.RequestHandler => async (request, response) => {
    try { await handler(request, response) }
    catch (error) {
      console.error('[client requests] request failed:', error instanceof Error ? error.message : error)
      response.status(500).json({ error: 'Client requests could not be loaded or saved.' })
    }
  }
  const actor = (request: Request, response: Response): RequestActor => response.locals.devBypass === true
    ? { actor: 'Local development bypass' } : { actorId: request.session?.user?.sub, actor: request.session?.user?.email }
  const scope = (request: Request, response: Response) => {
    const clientId = request.params.clientId
    if (typeof clientId !== 'string' || (source === 'demo'
      ? clientId !== DEMO_CLIENT_ID && !ADDITIONAL_DEMO_CLIENT_IDS.includes(clientId)
      : clientId !== 'quickbooks-sandbox')) {
      response.status(400).json({ error: 'The client is not available for this source.' })
      return null
    }
    return { source, clientId }
  }
  router.get('/:clientId/requests', guard(async (request, response) => {
    const target = scope(request, response)
    if (target) response.json({ durable: store.durable, requests: await store.list(target) })
  }))
  router.get('/:clientId/requests/:id', guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    if (typeof request.params.id !== 'string' || !uuid.test(request.params.id)) return void response.status(400).json({ error: 'Invalid request ID.' })
    const details = await store.get(target, request.params.id)
    if (!details) return void response.status(404).json({ error: 'Client request not found.' })
    response.json({ durable: store.durable, ...details })
  }))
  router.post('/:clientId/requests', guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    const input = validateClientRequest(request.body)
    const initialStatus = object(request.body) ? request.body.status : undefined
    if (!input || (initialStatus !== 'Draft' && initialStatus !== 'Sent' && initialStatus !== 'Waiting for Client')
      || (source === 'demo' && (input.quickBooksId !== undefined || input.transactionType !== undefined))) {
      return void response.status(400).json({ error: 'Invalid client request.' })
    }
    response.status(201).json({ durable: store.durable, ...await store.create(target, input, initialStatus, actor(request, response)) })
  }))
  const change = (parse: (body: Record<string, unknown>) => RequestChange | null) => guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    if (typeof request.params.id !== 'string' || !uuid.test(request.params.id) || !object(request.body)
      || typeof request.body.expectedVersion !== 'number' || !Number.isSafeInteger(request.body.expectedVersion)
      || request.body.expectedVersion < 1 || request.body.expectedVersion >= 2_147_483_647) {
      return void response.status(400).json({ error: 'Invalid request ID or version.' })
    }
    const action = parse(request.body)
    if (!action) return void response.status(400).json({ error: 'Invalid client request change.' })
    const details = await store.change(target, request.params.id, request.body.expectedVersion, action, actor(request, response))
    if (!details) return void response.status(409).json({ error: action.kind === 'status-changed' && action.status === 'Completed'
      ? 'The request changed, is unavailable, or requires verified receipt matching. Reload and review it.'
      : 'The request changed or is unavailable. Reload and try again.' })
    response.json({ durable: store.durable, ...details })
  })
  router.patch('/:clientId/requests/:id/status', change((body) =>
    status(body.status) && body.status !== 'Client Responded' ? { kind: 'status-changed', status: body.status } : null))
  router.post('/:clientId/requests/:id/messages', change((body) => {
    const ids = body.documentIds
    if ((body.sender !== 'Bookkeeper' && body.sender !== 'Recorded Client' && !(source === 'demo' && body.sender === 'Simulated Client'))
      || !text(body.message, 4000) || !optional(body.responseCategory, 200)
      || (body.sender === 'Bookkeeper' && body.responseCategory !== undefined)
      || (ids !== undefined && (!Array.isArray(ids) || ids.length > 20
        || ids.some((id) => typeof id !== 'string' || !uuid.test(id)) || new Set(ids).size !== ids.length))) return null
    return { kind: 'message-added', sender: body.sender, message: body.message.trim(), documentIds: ids, responseCategory: body.responseCategory?.trim() }
  }))
  router.post('/:clientId/requests/:id/documents', change((body) => {
    const document = validateDocument(body)
    return document && document.matchStatus !== 'Matched' && document.matchedTransactionId === undefined
      ? { kind: 'document-added', document } : null
  }))
  router.put('/:clientId/requests/:id/documents/:documentId', guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    if (typeof request.params.id !== 'string' || !uuid.test(request.params.id)
      || typeof request.params.documentId !== 'string' || !uuid.test(request.params.documentId)
      || !object(request.body) || typeof request.body.expectedVersion !== 'number'
      || !Number.isSafeInteger(request.body.expectedVersion) || request.body.expectedVersion < 1 || request.body.expectedVersion >= 2_147_483_647) {
      return void response.status(400).json({ error: 'Invalid request, document ID or version.' })
    }
    const document = validateDocument(request.body)
    if (!document || document.matchStatus === 'Matched' || document.matchedTransactionId !== undefined) {
      return void response.status(400).json({ error: 'Invalid document metadata. Receipt matching is unavailable.' })
    }
    const details = await store.change(target, request.params.id, request.body.expectedVersion,
      { kind: 'document-updated', documentId: request.params.documentId, document }, actor(request, response))
    if (!details) return void response.status(409).json({ error: 'The request or document changed or is unavailable. Reload and try again.' })
    response.json({ durable: store.durable, ...details })
  }))
  router.get('/:clientId/documents', guard(async (request, response) => {
    const target = scope(request, response)
    if (target) response.json({ durable: store.durable, documents: await store.listDocuments(target) })
  }))
  router.get('/:clientId/documents/:id/activity', guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    if (typeof request.params.id !== 'string' || !uuid.test(request.params.id)) return void response.status(400).json({ error: 'Invalid document ID.' })
    const activity = await store.documentHistory(target, request.params.id)
    if (!activity) return void response.status(404).json({ error: 'Document metadata not found.' })
    response.json({ durable: store.durable, activity })
  }))
  router.post('/:clientId/documents', guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    const document = validateDocument(request.body)
    if (!document || document.matchStatus === 'Matched' || document.matchedTransactionId !== undefined) {
      return void response.status(400).json({ error: 'Invalid document metadata. Receipt matching is unavailable.' })
    }
    response.status(201).json({ durable: store.durable, document: await store.saveDocument(target, document, actor(request, response)) })
  }))
  router.put('/:clientId/documents/:id', guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    if (typeof request.params.id !== 'string' || !uuid.test(request.params.id) || !object(request.body)
      || typeof request.body.expectedVersion !== 'number' || !Number.isSafeInteger(request.body.expectedVersion)
      || request.body.expectedVersion < 1 || request.body.expectedVersion >= 2_147_483_647) {
      return void response.status(400).json({ error: 'Invalid document ID or version.' })
    }
    const document = validateDocument(request.body)
    if (!document || document.matchStatus === 'Matched' || document.matchedTransactionId !== undefined) {
      return void response.status(400).json({ error: 'Invalid document metadata. Receipt matching is unavailable.' })
    }
    const saved = await store.saveDocument(target, document, actor(request, response), { id: request.params.id, version: request.body.expectedVersion })
    if (!saved) return void response.status(409).json({ error: 'The document changed or is unavailable. Reload and try again.' })
    response.json({ durable: store.durable, document: saved })
  }))
  return router
}
