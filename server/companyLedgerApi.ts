import crypto from 'node:crypto'
import express, { type Request, type RequestHandler, type Response } from 'express'
import { isValidIsoDate } from '../shared/period.js'
import { validJournalAuditCursor } from '../shared/journalAudit.js'
import { ACCOUNT_CLASSES, type AccountInput } from '../shared/companyAccounts.js'
import {
  companyLedgerActorFromSession,
  CompanyLedgerServiceError,
  type CompanyLedgerActor,
  type CompanyLedgerDraftValidation,
  type CreateJournalDraftInput,
  type EditJournalDraftInput,
  type JournalHistoryCursor,
  type JournalLineInput,
  type PostgresCompanyLedgerService,
} from './companyLedgerService.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS'])
const bodyKeys = {
  create: ['date', 'memo', 'expectedPeriodVersion', 'lines', 'reference'],
  edit: ['expectedVersion', 'memo', 'lines', 'date', 'expectedPeriodVersion', 'reference'],
  delete: ['expectedVersion', 'reason'],
} as const

type LedgerApiLocals = Record<string, unknown>
type LedgerOperation = (
  request: Request,
  response: Response<unknown, LedgerApiLocals>,
  actor: CompanyLedgerActor,
) => Promise<unknown>

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key))
const allowedKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))

const validVersion = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value < 2147483647

function validLines(value: unknown): value is JournalLineInput[] {
  return Array.isArray(value)
    && value.length >= 2
    && value.length <= 200
    && value.every((line) => object(line)
      && exactKeys(line, line.memo === undefined
        ? ['accountId', 'debitCents', 'creditCents']
        : ['accountId', 'debitCents', 'creditCents', 'memo'])
      && typeof line.accountId === 'string'
      && uuid.test(line.accountId)
      && typeof line.debitCents === 'number'
      && Number.isSafeInteger(line.debitCents)
      && typeof line.creditCents === 'number'
      && Number.isSafeInteger(line.creditCents)
      && (line.memo === undefined || (typeof line.memo === 'string' && line.memo.length <= 1000)))
}

function validOrigin(expectedOrigin: string, origin: string | undefined) {
  return !origin || origin === expectedOrigin
}

function equalToken(expected: unknown, supplied: string | undefined) {
  if (typeof expected !== 'string' || typeof supplied !== 'string') return false
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest()
  return crypto.timingSafeEqual(digest(expected), digest(supplied))
}

function sendError(response: Response, error: unknown) {
  if (error instanceof CompanyLedgerServiceError) {
    const status = {
      INVALID: 400,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      CONFLICT: 409,
      UNAVAILABLE: 503,
    }[error.code]
    return response.status(status).json({ error: error.message, code: error.code })
  }
  console.error('[company ledger API] request failed; details suppressed.')
  return response.status(500).json({ error: 'Company ledger operation failed.' })
}

export type CompanyLedgerApiService = Pick<
  PostgresCompanyLedgerService,
  | 'listAccounts'
  | 'createAccount'
  | 'editAccount'
  | 'archiveAccount'
  | 'readAccountAudit'
  | 'readPeriods'
  | 'createJournalDraft'
  | 'editJournalDraft'
  | 'validateJournalDraft'
  | 'softDeleteJournalDraft'
  | 'readJournalHistory'
  | 'readJournalAudit'
>

/**
 * Creates a protected but unmounted ledger API router. Mount only after
 * authenticating the deployment DB role and explicitly approving integration.
 */
export function createCompanyLedgerApiRouter(
  service: CompanyLedgerApiService,
  options: { appOrigin: string; localAccountManagement?: boolean },
) {
  let appOrigin: string
  try {
    const origin = new URL(options.appOrigin)
    if (origin.origin !== options.appOrigin || !['http:', 'https:'].includes(origin.protocol)) {
      throw new Error('Invalid origin')
    }
    appOrigin = origin.origin
  } catch {
    throw new TypeError('Company ledger API requires an exact HTTP(S) application origin.')
  }

  const router = express.Router()
  router.use((request, response, next) => {
    try {
      companyLedgerActorFromSession(request.session)
      next()
    } catch {
      response.status(401).json({ error: 'Authentication required.' })
    }
  })
  router.use((request, response, next) => {
    if (safeMethods.has(request.method)) return next()
    if (!validOrigin(appOrigin, request.get('origin'))
      || !equalToken(request.session?.csrfToken, request.get('x-csrf-token'))) {
      return response.status(403).json({ error: 'Invalid CSRF token.' })
    }
    next()
  })

  const endpoint = (operation: LedgerOperation): RequestHandler =>
    async (request, response) => {
      let actor: CompanyLedgerActor
      try {
        actor = companyLedgerActorFromSession(request.session)
      } catch {
        return response.status(401).json({ error: 'Authentication required.' })
      }
      try {
        await operation(request, response, actor)
      } catch (error) {
        sendError(response, error)
      }
    }

  const companyId = (request: Request, response: Response): string | null => {
    const value = request.params.companyId
    if (typeof value !== 'string' || !uuid.test(value)) {
      response.status(400).json({ error: 'Invalid company ID.' })
      return null
    }
    return value
  }

  const entryId = (request: Request, response: Response): string | null => {
    const value = request.params.entryId
    if (typeof value !== 'string' || !uuid.test(value)) {
      response.status(400).json({ error: 'Invalid journal entry ID.' })
      return null
    }
    return value
  }

  const validateResult = (result: CompanyLedgerDraftValidation, response: Response) => {
    if (result.ok) return response.json({ valid: true, version: result.version })
    return response.status(result.code === 'INVALID' ? 400 : 409).json({
      valid: false,
      code: result.code,
      error: result.message,
      version: result.version,
    })
  }

  router.get('/:companyId/accounts', endpoint(async (request, response, actor) => {
    const id = companyId(request, response)
    if (id) response.json({ accounts: await service.listAccounts(actor, id) })
  }))

  if (options.localAccountManagement) {
    const accountId = (request: Request, response: Response): string | null => {
      const value = request.params.accountId
      if (typeof value !== 'string' || !uuid.test(value)) {
        response.status(400).json({ error: 'Invalid account ID.' })
        return null
      }
      return value
    }
    const accountInput = (body: unknown, editing: boolean): AccountInput | null => {
      const keys = editing ? ['code', 'name', 'description', 'accountClass', 'expectedVersion'] : ['code', 'name', 'description', 'accountClass']
      if (!object(body) || !exactKeys(body, keys)
        || typeof body.code !== 'string' || typeof body.name !== 'string' || typeof body.description !== 'string'
        || typeof body.accountClass !== 'string'
        || (editing && !validVersion(body.expectedVersion))) return null
      const accountClass = ACCOUNT_CLASSES.find((item) => item === body.accountClass)
      return accountClass ? { code: body.code, name: body.name, description: body.description, accountClass } : null
    }
    router.post('/:companyId/accounts', endpoint(async (request, response, actor) => {
      const id = companyId(request, response)
      const input = accountInput(request.body, false)
      if (!id) return
      if (!input) return response.status(400).json({ error: 'Invalid account details.' })
      response.status(201).json({ account: await service.createAccount(actor, id, input) })
    }))
    router.patch('/:companyId/accounts/:accountId', endpoint(async (request, response, actor) => {
      const id = companyId(request, response)
      const selected = accountId(request, response)
      const input = accountInput(request.body, true)
      if (!id || !selected) return
      if (!input || !object(request.body) || !validVersion(request.body.expectedVersion)) {
        return response.status(400).json({ error: 'Invalid account update.' })
      }
      response.json({ account: await service.editAccount(actor, id, selected, request.body.expectedVersion, input) })
    }))
    router.post('/:companyId/accounts/:accountId/archive', endpoint(async (request, response, actor) => {
      const id = companyId(request, response)
      const selected = accountId(request, response)
      if (!id || !selected) return
      if (!object(request.body) || !exactKeys(request.body, ['expectedVersion']) || !validVersion(request.body.expectedVersion)) {
        return response.status(400).json({ error: 'A valid account version is required.' })
      }
      response.json({ account: await service.archiveAccount(actor, id, selected, request.body.expectedVersion) })
    }))
    router.get('/:companyId/account-audit', endpoint(async (request, response, actor) => {
      const id = companyId(request, response)
      if (id) response.json({ events: await service.readAccountAudit(actor, id) })
    }))
  }

  router.get('/:companyId/periods', endpoint(async (request, response, actor) => {
    const id = companyId(request, response)
    if (id) response.json({ periods: await service.readPeriods(actor, id) })
  }))

  router.post('/:companyId/journal-drafts', endpoint(async (request, response, actor) => {
    const id = companyId(request, response)
    if (!id) return
    const body = request.body
    if (!object(body) || !allowedKeys(body, bodyKeys.create)
      || typeof body.date !== 'string' || !isValidIsoDate(body.date)
      || typeof body.memo !== 'string' || body.memo.trim().length === 0 || body.memo.length > 2000
      || (body.reference !== undefined && body.reference !== null && typeof body.reference !== 'string')
      || !validVersion(body.expectedPeriodVersion) || !validLines(body.lines)) {
      return response.status(400).json({ error: 'Invalid journal draft.' })
    }
    const input: CreateJournalDraftInput = {
      date: body.date,
      memo: body.memo,
      expectedPeriodVersion: body.expectedPeriodVersion,
      lines: body.lines,
      ...(body.reference !== undefined ? { reference: body.reference } : {}),
    }
    response.status(201).json({ entry: await service.createJournalDraft(actor, id, input) })
  }))

  router.patch('/:companyId/journal-drafts/:entryId', endpoint(async (request, response, actor) => {
    const id = companyId(request, response)
    const journalId = entryId(request, response)
    if (!id || !journalId) return
    const body = request.body
    if (!object(body) || !allowedKeys(body, bodyKeys.edit)
      || !validVersion(body.expectedVersion)
      || typeof body.memo !== 'string' || body.memo.trim().length === 0 || body.memo.length > 2000
      || (body.date !== undefined && (typeof body.date !== 'string' || !isValidIsoDate(body.date) || !validVersion(body.expectedPeriodVersion)))
      || (body.date === undefined && body.expectedPeriodVersion !== undefined)
      || (body.reference !== undefined && body.reference !== null && typeof body.reference !== 'string')
      || !validLines(body.lines)) {
      return response.status(400).json({ error: 'Invalid journal draft update.' })
    }
    const input: EditJournalDraftInput = {
      expectedVersion: body.expectedVersion,
      memo: body.memo,
      lines: body.lines,
      ...(typeof body.date === 'string' && validVersion(body.expectedPeriodVersion) ? { date: body.date, expectedPeriodVersion: body.expectedPeriodVersion } : {}),
      ...(body.reference !== undefined ? { reference: body.reference } : {}),
    }
    response.json({ entry: await service.editJournalDraft(actor, id, journalId, input) })
  }))

  router.get('/:companyId/journal-drafts/:entryId/validation', endpoint(async (request, response, actor) => {
    const id = companyId(request, response)
    const journalId = entryId(request, response)
    if (!id || !journalId) return
    validateResult(await service.validateJournalDraft(actor, id, journalId), response)
  }))

  if (options.localAccountManagement) {
    router.post('/:companyId/journal-drafts/:entryId/validation', endpoint(async (request, response, actor) => {
      const id = companyId(request, response)
      const journalId = entryId(request, response)
      if (!id || !journalId) return
      if (!object(request.body) || Object.keys(request.body).length) {
        return response.status(400).json({ error: 'Invalid validation request.' })
      }
      validateResult(await service.validateJournalDraft(actor, id, journalId, true), response)
    }))
  }

  router.delete('/:companyId/journal-drafts/:entryId', endpoint(async (request, response, actor) => {
    const id = companyId(request, response)
    const journalId = entryId(request, response)
    if (!id || !journalId) return
    const body = request.body
    if (!object(body) || !exactKeys(body, bodyKeys.delete)
      || !validVersion(body.expectedVersion)
      || typeof body.reason !== 'string' || body.reason.trim().length === 0 || body.reason.length > 2000) {
      return response.status(400).json({ error: 'A valid expected version and deletion reason are required.' })
    }
    response.json({
      entry: await service.softDeleteJournalDraft(actor, id, journalId, body.expectedVersion, body.reason),
    })
  }))

  router.get('/:companyId/journal-history', endpoint(async (request, response, actor) => {
    const id = companyId(request, response)
    if (!id) return
    const query = request.query
    const allowed = ['limit', 'beforeDate', 'beforeId', 'search']
    if (Object.keys(query).some((key) => !allowed.includes(key))) {
      return response.status(400).json({ error: 'Invalid journal history query.' })
    }
    let limit: number | undefined
    if (query.limit !== undefined) {
      if (typeof query.limit !== 'string' || !/^[0-9]{1,3}$/.test(query.limit)) {
        return response.status(400).json({ error: 'Invalid journal history limit.' })
      }
      limit = Number(query.limit)
    }
    const beforeDate = query.beforeDate
    const beforeId = query.beforeId
    let before: JournalHistoryCursor | undefined
    if (beforeDate !== undefined || beforeId !== undefined) {
      if (typeof beforeDate !== 'string' || !isValidIsoDate(beforeDate)
        || typeof beforeId !== 'string' || !uuid.test(beforeId)) {
        return response.status(400).json({ error: 'Invalid journal history cursor.' })
      }
      before = { date: beforeDate, id: beforeId }
    }
    const search = query.search
    if (search !== undefined && (typeof search !== 'string' || search.length > 200 || search.includes('\0'))) {
      return response.status(400).json({ error: 'Invalid journal history search.' })
    }
    response.json({ history: await service.readJournalHistory(actor, id, { limit, before, search }) })
  }))

  router.get('/:companyId/journal-audit', endpoint(async (request, response, actor) => {
    const id = companyId(request, response)
    if (!id) return
    const query = request.query
    if (Object.keys(query).some((key) => !['limit', 'beforeTimestamp', 'beforeId', 'beforeSource', 'search'].includes(key))) {
      return response.status(400).json({ error: 'Invalid journal audit query.' })
    }
    let limit: number | undefined
    if (query.limit !== undefined) {
      if (typeof query.limit !== 'string' || !/^[0-9]{1,3}$/.test(query.limit)
        || Number(query.limit) < 1 || Number(query.limit) > 100) {
        return response.status(400).json({ error: 'Invalid journal audit limit.' })
      }
      limit = Number(query.limit)
    }
    let before
    if (query.beforeTimestamp !== undefined || query.beforeId !== undefined || query.beforeSource !== undefined) {
      const cursor = { timestamp: query.beforeTimestamp, id: query.beforeId, source: query.beforeSource }
      if (!validJournalAuditCursor(cursor)) return response.status(400).json({ error: 'Invalid journal audit cursor.' })
      before = cursor
    }
    const search = query.search
    if (search !== undefined && (typeof search !== 'string' || search.length > 200 || search.includes('\0'))) {
      return response.status(400).json({ error: 'Invalid journal audit search.' })
    }
    response.json(await service.readJournalAudit(actor, id, { limit, before, search }))
  }))

  return router
}
