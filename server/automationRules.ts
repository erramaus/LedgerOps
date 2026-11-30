import express, { type Request, type Response } from 'express'
import { DEMO_CLIENT_ID } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS } from '../shared/demoCompanyBooks.js'
import type { Actor, AutomationEventInput, AutomationRuleInput, AutomationRuleStore, AutomationSource, RuleChange } from './automationRuleStore.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const text = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit
const optionalText = (value: unknown, limit: number): value is string | undefined =>
  value === undefined || text(value, limit)
const amount = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647)
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export function validateAutomationRuleInput(value: unknown): AutomationRuleInput | null {
  if (!isObject(value)) return null
  const { name, enabled, priority, payeeContains, descriptionContains, minAmountCents, maxAmountCents, transactionKind, category, memo, reviewPriority } = value
  if (!text(name, 200) || typeof enabled !== 'boolean'
    || typeof priority !== 'number' || !Number.isSafeInteger(priority) || priority < 1 || priority > 2_147_483_647
    || !optionalText(payeeContains, 200) || !optionalText(descriptionContains, 200)
    || !optionalText(memo, 1000) || !amount(minAmountCents) || !amount(maxAmountCents)
    || (minAmountCents !== undefined && maxAmountCents !== undefined && minAmountCents > maxAmountCents)
    || (transactionKind !== 'Any' && transactionKind !== 'Expense' && transactionKind !== 'Deposit')
    || !text(category, 200) || (reviewPriority !== 'High' && reviewPriority !== 'Medium' && reviewPriority !== 'Low')
    || (!payeeContains && !descriptionContains && minAmountCents === undefined && maxAmountCents === undefined && transactionKind === 'Any')
    || (payeeContains !== undefined && !/[a-z0-9]/i.test(payeeContains))
    || (descriptionContains !== undefined && !/[a-z0-9]/i.test(descriptionContains))) return null
  return {
    name: name.trim(), enabled, priority, payeeContains: payeeContains?.trim(), descriptionContains: descriptionContains?.trim(),
    minAmountCents, maxAmountCents, transactionKind, category: category.trim(), memo: memo?.trim(), reviewPriority,
  }
}

function knownClient(source: AutomationSource, clientId: string) {
  return source === 'demo'
    ? clientId === DEMO_CLIENT_ID || ADDITIONAL_DEMO_CLIENT_IDS.includes(clientId)
    : clientId === 'quickbooks-sandbox'
}

export function createAutomationRuleRouter(source: AutomationSource, store: AutomationRuleStore) {
  const router = express.Router()
  const guard = (handler: (request: Request, response: Response) => Promise<void>): express.RequestHandler => async (request, response) => {
    try { await handler(request, response) }
    catch (error) {
      console.error('[automation rules] request failed:', error instanceof Error ? error.message : error)
      response.status(500).json({ error: 'Automation rules could not be loaded or saved.' })
    }
  }
  const actor = (request: Request, response: Response): Actor => response.locals.devBypass === true
    ? { actor: 'Local development bypass' }
    : { actorId: request.session?.user?.sub, actor: request.session?.user?.email }
  const scope = (request: Request, response: Response) => {
    const clientId = request.params.clientId
    if (typeof clientId !== 'string' || !knownClient(source, clientId)) {
      response.status(400).json({ error: 'The automation client is not available for this source.' })
      return null
    }
    return { source, clientId }
  }
  router.get('/:clientId/rules', guard(async (request, response) => {
    const target = scope(request, response)
    if (target) response.json({ durable: store.durable, rules: await store.list(target) })
  }))
  router.get('/:clientId/activity', guard(async (request, response) => {
    const target = scope(request, response)
    if (target) response.json({ durable: store.durable, activity: await store.history(target) })
  }))
  router.post('/:clientId/activity', guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    const body = request.body
    if (!isObject(body)
      || (body.kind !== 'suggestion-generated' && body.kind !== 'suggestion-accepted' && body.kind !== 'suggestion-rejected'
        && body.kind !== 'recurring-confirmed' && body.kind !== 'recurring-dismissed')
      || !text(body.summary, 500) || !optionalText(body.detail, 1000) || !optionalText(body.referenceId, 300)) {
      return void response.status(400).json({ error: 'Invalid automation activity.' })
    }
    const event: AutomationEventInput = {
      kind: body.kind, summary: body.summary.trim(), detail: body.detail?.trim(), referenceId: body.referenceId?.trim(),
    }
    response.status(201).json({ durable: store.durable, activity: await store.recordActivity(target, event, actor(request, response)) })
  }))
  router.post('/:clientId/rules', guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    const input = validateAutomationRuleInput(request.body)
    if (!input) return void response.status(400).json({ error: 'Invalid automation rule.' })
    const rule = await store.create(target, input, actor(request, response))
    response.status(201).json({ durable: store.durable, rule })
  }))
  const applyChange = (parse: (body: Record<string, unknown>) => RuleChange | null) => guard(async (request, response) => {
    const target = scope(request, response)
    if (!target) return
    if (typeof request.params.id !== 'string' || !uuid.test(request.params.id) || !isObject(request.body)
      || typeof request.body.expectedVersion !== 'number' || !Number.isSafeInteger(request.body.expectedVersion)
      || request.body.expectedVersion < 1 || request.body.expectedVersion >= 2_147_483_647) {
      return void response.status(400).json({ error: 'Invalid rule ID or version.' })
    }
    const change = parse(request.body)
    if (!change) return void response.status(400).json({ error: 'Invalid automation rule change.' })
    const rule = await store.change(target, request.params.id, request.body.expectedVersion, change, actor(request, response))
    if (!rule) return void response.status(409).json({ error: 'The rule changed or no longer exists. Reload and try again.' })
    response.json({ durable: store.durable, rule })
  })
  router.put('/:clientId/rules/:id', applyChange((body) => {
    const input = validateAutomationRuleInput(body)
    return input ? { kind: 'update', input } : null
  }))
  router.patch('/:clientId/rules/:id/enabled', applyChange((body) =>
    typeof body.enabled === 'boolean' ? { kind: 'enable', enabled: body.enabled } : null))
  router.delete('/:clientId/rules/:id', applyChange(() => ({ kind: 'delete' })))
  return router
}
