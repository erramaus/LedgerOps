import express, { type Request, type Response } from 'express'
import { CompanyAccessError, CompanyConflictError, type AccountType, type ManagedCompany, type ManagementContext } from './firmStore.js'

export interface CompanyManagementStore {
  readonly durable: boolean
  setAccountType(context: ManagementContext, type: AccountType): Promise<AccountType>
  listCompanies(context: ManagementContext): Promise<{ accountType: AccountType | null; companies: ManagedCompany[] }>
  getCompany(context: ManagementContext, id: string): Promise<ManagedCompany>
  createCompany(context: ManagementContext, name: string): Promise<ManagedCompany>
  changeCompany(context: ManagementContext, id: string, version: number, change: { name: string } | { archive: true }): Promise<ManagedCompany>
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const keys = (value: Record<string, unknown>, expected: string[]) => Object.keys(value).length === expected.length && Object.keys(value).every((key) => expected.includes(key))
const validName = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 200
const validVersion = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value < 2147483647

export function createCompanyManagementRouter(store?: CompanyManagementStore) {
  const router = express.Router()
  const guard = (handler: (request: Request, response: Response, context: ManagementContext, store: CompanyManagementStore) => Promise<void>): express.RequestHandler =>
    async (request, response) => {
      const binding = request.session?.ownerIdentity
      if (!binding || !request.session.user) return void response.status(401).json({ error: 'Authentication required.' })
      if (!store) return void response.status(503).json({ error: 'Company management is unavailable.' })
      try {
        await handler(request, response, { firmId: binding.firmId, userId: binding.userId }, store)
      } catch (error) {
        if (error instanceof CompanyAccessError) return void response.status(403).json({ error: 'Company access denied.' })
        if (error instanceof CompanyConflictError) return void response.status(409).json({ error: 'The company or account conflicts with current state.' })
        console.error('[company management] request failed; details suppressed.')
        response.status(500).json({ error: 'Company management operation failed.' })
      }
    }
  const id = (request: Request, response: Response) => {
    const value = request.params.id
    if (typeof value !== 'string' || !uuid.test(value)) { response.status(400).json({ error: 'Invalid company ID.' }); return null }
    return value
  }
  router.put('/account-type', guard(async (request, response, context, target) => {
    if (!object(request.body) || !keys(request.body, ['accountType']) || (request.body.accountType !== 'business' && request.body.accountType !== 'bookkeeper')) return void response.status(400).json({ error: 'Invalid account type.' })
    response.json({ accountType: await target.setAccountType(context, request.body.accountType) })
  }))
  router.get('/', guard(async (_request, response, context, target) => {
    response.json({ durable: target.durable, ...await target.listCompanies(context) })
  }))
  router.post('/', guard(async (request, response, context, target) => {
    if (!object(request.body) || !keys(request.body, ['name']) || !validName(request.body.name)) return void response.status(400).json({ error: 'Invalid company.' })
    response.status(201).json({ durable: target.durable, company: await target.createCompany(context, request.body.name) })
  }))
  router.get('/:id', guard(async (request, response, context, target) => {
    const companyId = id(request, response)
    if (companyId) response.json({ durable: target.durable, company: await target.getCompany(context, companyId) })
  }))
  router.patch('/:id', guard(async (request, response, context, target) => {
    const companyId = id(request, response)
    if (!companyId) return
    if (!object(request.body) || !keys(request.body, ['name', 'expectedVersion']) || !validName(request.body.name) || !validVersion(request.body.expectedVersion)) return void response.status(400).json({ error: 'Invalid company update.' })
    response.json({ durable: target.durable, company: await target.changeCompany(context, companyId, request.body.expectedVersion, { name: request.body.name }) })
  }))
  router.post('/:id/archive', guard(async (request, response, context, target) => {
    const companyId = id(request, response)
    if (!companyId) return
    if (!object(request.body) || !keys(request.body, ['expectedVersion']) || !validVersion(request.body.expectedVersion)) return void response.status(400).json({ error: 'Invalid company version.' })
    response.json({ durable: target.durable, company: await target.changeCompany(context, companyId, request.body.expectedVersion, { archive: true }) })
  }))
  return router
}
