import { apiFetch } from './apiClient'

export type LocalAccountingSoftware = 'quickbooks_online' | 'xero' | 'other' | 'none'
export type LocalClient = {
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
export type LocalClientDetails = Omit<LocalClient, 'id' | 'firmId' | 'archived' | 'version'>
export type LocalClientList = { accountType: 'business' | 'bookkeeper' | null; clients: LocalClient[]; managementAvailable: boolean }

export class LocalClientApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export class LocalClientSetupError extends Error {
  constructor(message: string, readonly client: LocalClient) {
    super(message)
  }
}

export class LocalClientCreateUncertainError extends Error {}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const validClient = (value: unknown): value is LocalClient => object(value)
  && text(value.id) && uuid.test(value.id) && text(value.firmId) && uuid.test(value.firmId)
  && text(value.name) && text(value.contactName) && text(value.email) && text(value.phone)
  && text(value.businessType) && text(value.notes)
  && ['quickbooks_online', 'xero', 'other', 'none'].includes(String(value.accountingSoftware))
  && typeof value.archived === 'boolean' && typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version > 0

async function request(path: string, init?: RequestInit) {
  let response: Response
  try { response = await apiFetch(path, init) }
  catch { throw new Error('Local PostgreSQL client management is unavailable. Check the local accounting server.') }
  let body: unknown
  try { body = await response.json() } catch { throw new Error('The local server returned an invalid response.') }
  if (!response.ok) {
    const message = object(body) && text(body.error) ? body.error : 'Local client management failed.'
    if (response.status === 503 && object(body) && body.code === 'BOOKS_INITIALIZATION_FAILED' && validClient(body.client)) {
      throw new LocalClientSetupError(message, body.client)
    }
    throw new LocalClientApiError(response.status, message)
  }
  return body
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export async function listLocalClients(): Promise<LocalClientList | null> {
  let response: Response
  try { response = await apiFetch('/api/local-ledger/clients') }
  catch { throw new Error('Local PostgreSQL client management is unavailable. Check the local accounting server.') }
  if (response.status === 404) {
    let legacy: Response
    try { legacy = await apiFetch('/api/local-ledger/company') }
    catch { throw new Error('Local PostgreSQL client management is unavailable. Check the local accounting server.') }
    if (legacy.status === 404) return null
    if (!legacy.ok) throw new LocalClientApiError(legacy.status, 'The local accounting workspace could not be checked.')
    return { accountType: null, clients: [], managementAvailable: false }
  }
  let body: unknown
  try { body = await response.json() } catch { throw new Error('The local server returned an invalid response.') }
  if (!response.ok) {
    const message = object(body) && text(body.error) ? body.error : 'Local client management failed.'
    throw new LocalClientApiError(response.status, message)
  }
  if (!object(body) || !Array.isArray(body.clients)
    || !(body.accountType === null || body.accountType === 'business' || body.accountType === 'bookkeeper')
    || !body.clients.every(validClient)) throw new Error('The local server returned invalid client records.')
  return { accountType: body.accountType, clients: body.clients, managementAvailable: true }
}

export async function createLocalClient(details: LocalClientDetails) {
  let body: unknown
  try {
    body = await request('/api/local-ledger/clients', json('POST', details))
  } catch (error) {
    if (error instanceof LocalClientSetupError || (error instanceof LocalClientApiError && error.status < 500)) throw error
    throw new LocalClientCreateUncertainError('The save result could not be confirmed. Check the client list before trying to create this client again.')
  }
  if (!object(body) || !validClient(body.client) || body.booksReady !== true) {
    throw new LocalClientCreateUncertainError('The save result could not be confirmed. Check the client list before trying to create this client again.')
  }
  return body.client
}

export async function initializeLocalClient(id: string) {
  if (!uuid.test(id)) throw new Error('Invalid client ID.')
  const body = await request(`/api/local-ledger/clients/${id}/initialize`, json('POST', {}))
  if (!object(body) || body.booksReady !== true) throw new Error('Client books could not be initialized.')
}

export async function updateLocalClient(id: string, version: number, details: LocalClientDetails) {
  if (!uuid.test(id)) throw new Error('Invalid client ID.')
  const body = await request(`/api/local-ledger/clients/${id}`, json('PATCH', { ...details, expectedVersion: version }))
  if (!object(body) || !validClient(body.client)) throw new Error('The local server returned an invalid client record.')
  return body.client
}

export async function archiveLocalClient(id: string, version: number) {
  if (!uuid.test(id)) throw new Error('Invalid client ID.')
  const body = await request(`/api/local-ledger/clients/${id}/archive`, json('POST', { expectedVersion: version }))
  if (!object(body) || !validClient(body.client) || !body.client.archived) throw new Error('The local server returned an invalid archived client.')
  return body.client
}
