import express, { type Request, type Response } from 'express'
import { CompanyAccessError } from './firmStore.js'
import type { CompanyContext, FirmClientRequestStore, FirmRequestChange, FirmRequestStatus } from './firmClientRequestStore.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 4000
const keys = (value: Record<string, unknown>, allowed: string[]) => Object.keys(value).every((key) => allowed.includes(key))
const validVersion = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value < 2147483647
const statuses: readonly FirmRequestStatus[] = ['Draft', 'Sent', 'Waiting for Client', 'Client Responded', 'Needs Follow-Up']
const validStatus = (value: unknown): value is FirmRequestStatus => typeof value === 'string' && statuses.some((status) => status === value)

/** Mount only after real-session authentication and CSRF middleware. */
export function createFirmClientRequestRouter(store?: FirmClientRequestStore) {
  const router = express.Router()
  const guard = (handler: (request: Request, response: Response, context: CompanyContext, store: FirmClientRequestStore) => Promise<void>): express.RequestHandler =>
    async (request, response) => {
      const binding = request.session?.ownerIdentity
      if (!binding || !request.session.user) return void response.status(401).json({ error: 'Authentication required.' })
      if (!store) return void response.status(503).json({ error: 'Company request storage is unavailable.' })
      const clientId = request.params.clientId
      if (typeof clientId !== 'string' || !uuid.test(clientId)) return void response.status(400).json({ error: 'Invalid company ID.' })
      try {
        await handler(request, response, { firmId: binding.firmId, userId: binding.userId, clientId, requireOwner: true }, store)
      } catch (error) {
        if (error instanceof CompanyAccessError) return void response.status(403).json({ error: 'Company access denied.' })
        console.error('[firm requests] request failed; details suppressed.')
        response.status(500).json({ error: 'Company requests could not be loaded or saved.' })
      }
    }
  const requestId = (request: Request, response: Response) => {
    const id = request.params.id
    if (typeof id !== 'string' || !uuid.test(id)) {
      response.status(400).json({ error: 'Invalid request ID.' })
      return null
    }
    return id
  }
  router.get('/:clientId/requests', guard(async (_request, response, context, target) => {
    response.json({ durable: target.durable, requests: await target.list(context) })
  }))
  const read = (activityOnly: boolean) => guard(async (request, response, context, target) => {
    const id = requestId(request, response)
    if (!id) return
    const details = await target.get(context, id)
    if (!details) return void response.status(404).json({ error: 'Company request not found.' })
    response.json(activityOnly ? { durable: target.durable, activity: details.activity } : { durable: target.durable, ...details })
  })
  router.get('/:clientId/requests/:id', read(false))
  router.get('/:clientId/requests/:id/activity', read(true))
  router.post('/:clientId/requests', guard(async (request, response, context, target) => {
    if (!object(request.body) || !keys(request.body, ['question']) || !text(request.body.question)) {
      return void response.status(400).json({ error: 'Invalid company request.' })
    }
    response.status(201).json({ durable: target.durable, ...await target.create(context, request.body.question) })
  }))
  const change = (parse: (body: Record<string, unknown>) => FirmRequestChange | null) => guard(async (request, response, context, target) => {
    const id = requestId(request, response)
    if (!id) return
    if (!object(request.body) || !validVersion(request.body.expectedVersion)) return void response.status(400).json({ error: 'Invalid request version.' })
    const action = parse(request.body)
    if (!action) return void response.status(400).json({ error: 'Invalid company request change.' })
    const details = await target.change(context, id, request.body.expectedVersion, action)
    if (!details) return void response.status(409).json({ error: 'The request changed or is unavailable.' })
    response.json({ durable: target.durable, ...details })
  })
  router.patch('/:clientId/requests/:id/status', change((body) =>
    keys(body, ['expectedVersion', 'status']) && validStatus(body.status) ? { kind: 'status-changed', status: body.status } : null))
  router.post('/:clientId/requests/:id/messages', change((body) => {
    if (!keys(body, ['expectedVersion', 'message', 'documentIds']) || !text(body.message)) return null
    const documentIds = body.documentIds === undefined ? [] : body.documentIds
    if (!Array.isArray(documentIds) || documentIds.length > 20 || documentIds.some((id) => typeof id !== 'string' || !uuid.test(id))
      || new Set(documentIds).size !== documentIds.length) return null
    return { kind: 'message-added', message: body.message, documentIds }
  }))
  return router
}
