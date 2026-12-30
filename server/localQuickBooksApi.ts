import { randomBytes, timingSafeEqual } from 'node:crypto'
import express, { type Request, type Response } from 'express'
import { companyLedgerActorFromSession } from './companyLedgerService.js'
import { LocalClientManagementError } from './localClientManagement.js'
import { LocalQuickBooksError, localQuickBooksEntities, localQuickBooksReports, type LocalQuickBooksEntity, type LocalQuickBooksReport, type LocalQuickBooksService } from './localQuickBooks.js'

const stateLifetime = 10 * 60 * 1000
const saveSession = (request: Request) => new Promise<void>((resolve, reject) =>
  request.session.save((error) => error ? reject(error) : resolve()))
const reloadSession = (request: Request) => new Promise<void>((resolve, reject) =>
  request.session.reload((error) => error ? reject(error) : resolve()))

function actor(request: Request) {
  companyLedgerActorFromSession(request.session)
  const identity = request.session.ownerIdentity
  const subject = request.session.user?.sub
  if (!identity || !subject) throw new LocalQuickBooksError('FORBIDDEN', 'A real authenticated session is required.')
  return { ...identity, subject }
}

function failure(response: Response, error: unknown) {
  if (error instanceof LocalClientManagementError) {
    return response.status(error.code === 'NOT_FOUND' ? 404 : 403).json({ error: 'Client access was denied.' })
  }
  if (error instanceof LocalQuickBooksError) {
    const status = error.code === 'FORBIDDEN' ? 403 : error.code === 'NOT_CONNECTED' ? 404
      : error.code === 'ALREADY_CONNECTED' || error.code === 'REALM_IN_USE' || error.code === 'RECONNECT' || error.code === 'CONFLICT' ? 409 : 503
    return response.status(status).json({ error: error.message })
  }
  console.error('[local QuickBooks] request failed; details suppressed.')
  return response.status(503).json({ error: 'Local QuickBooks is unavailable. Check the local server and reconnect if necessary.' })
}

export function createLocalQuickBooksRouter(service: LocalQuickBooksService, now: () => number = Date.now) {
  const router = express.Router()
  router.get('/availability', (_request, response) => response.json({ enabled: true }))
  router.get('/callback', async (request, response) => {
    response.setHeader('Referrer-Policy', 'no-referrer')
    const { state, code, realmId, error } = request.query
    if (typeof state !== 'string' || !/^[a-f0-9]{64}$/.test(state)) {
      console.error('[local QuickBooks] Sandbox connection failed at stage: OAuth validation.')
      delete request.session.localQuickBooksOAuth
      try { await saveSession(request) } catch { console.error('[local QuickBooks] OAuth state could not be cleared.') }
      return void response.redirect('/LedgerOps/?local_quickbooks=error')
    }
    let pending: typeof request.session.localQuickBooksOAuth
    try {
      pending = await service.consumeOAuthState(state, async () => {
        await reloadSession(request)
        const transaction = request.session.localQuickBooksOAuth
        delete request.session.localQuickBooksOAuth
        await saveSession(request)
        return transaction
      })
    } catch {
      console.error('[local QuickBooks] Sandbox connection failed at stage: OAuth validation (state storage).')
      return void response.redirect('/LedgerOps/?local_quickbooks=error')
    }
    if (!pending || error || !/^[a-f0-9]{64}$/.test(pending.state) || !/^[a-f0-9]{64}$/.test(pending.nonce)
      || !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))
      || typeof code !== 'string' || typeof realmId !== 'string'
      || now() < pending.createdAt || now() - pending.createdAt > stateLifetime) {
      console.error('[local QuickBooks] Sandbox connection failed at stage: OAuth validation.')
      return void response.redirect('/LedgerOps/?local_quickbooks=error')
    }
    let current: ReturnType<typeof actor>
    try {
      current = actor(request)
      if (current.firmId !== pending.firmId || current.userId !== pending.userId) throw new Error('Identity changed.')
    } catch {
      console.error('[local QuickBooks] Sandbox connection failed at stage: OAuth validation (identity).')
      return void response.redirect('/LedgerOps/?local_quickbooks=error')
    }
    try {
      await service.connect(current, pending.companyId, code, realmId, state, pending.nonce)
      response.redirect('/LedgerOps/?local_quickbooks=connected')
    } catch (failure) {
      const reason = failure instanceof LocalQuickBooksError && failure.code === 'REALM_IN_USE'
        ? 'realm_in_use' : failure instanceof LocalQuickBooksError && failure.message.includes('revocation was not confirmed')
          ? 'revoke_unconfirmed' : 'error'
      response.redirect(`/LedgerOps/?local_quickbooks=${reason}`)
    }
  })
  router.get('/:id/status', async (request, response) => {
    try { response.json(await service.status(actor(request), request.params.id)) } catch (error) { failure(response, error) }
  })
  router.post('/:id/connect', async (request, response) => {
    try {
      const current = actor(request)
      await service.authorize(current, request.params.id)
      const status = await service.status(current, request.params.id)
      if (status.connected) throw new LocalQuickBooksError('ALREADY_CONNECTED', 'Disconnect this client before reconnecting.')
      const state = randomBytes(32).toString('hex')
      const nonce = randomBytes(32).toString('hex')
      const authorizationUrl = service.authorizationUrl(state, nonce)
      request.session.localQuickBooksOAuth = {
        state, nonce, createdAt: now(), firmId: current.firmId, userId: current.userId, companyId: request.params.id,
      }
      await saveSession(request)
      response.json({ authorizationUrl })
    } catch (error) { failure(response, error) }
  })
  router.post('/:id/disconnect', async (request, response) => {
    try {
      await service.disconnect(actor(request), request.params.id)
      response.status(204).end()
    } catch (error) { failure(response, error) }
  })
  router.post('/:id/forget', async (request, response) => {
    if (!request.body || typeof request.body !== 'object' || request.body.confirmManualRevocation !== true
      || Object.keys(request.body).length !== 1) {
      return void response.status(400).json({ error: 'Confirm that access was revoked in Intuit before removing the local connection.' })
    }
    try {
      await service.forget(actor(request), request.params.id)
      response.status(204).end()
    } catch (error) { failure(response, error) }
  })
  router.get('/:id/records', async (request, response) => {
    const { entity, start = '1' } = request.query
    if (typeof entity !== 'string' || !localQuickBooksEntities.some((item) => item === entity)
      || typeof start !== 'string' || !/^[1-9]\d{0,6}$/.test(start)) {
      return void response.status(400).json({ error: 'Select a valid Sandbox record type and page.' })
    }
    try { response.json(await service.query(actor(request), request.params.id, entity as LocalQuickBooksEntity, Number(start))) }
    catch (error) { failure(response, error) }
  })
  router.get('/:id/count', async (request, response) => {
    const { entity } = request.query
    if (typeof entity !== 'string' || !localQuickBooksEntities.some((item) => item === entity)) {
      return void response.status(400).json({ error: 'Select a valid Sandbox record type.' })
    }
    try { response.json(await service.count(actor(request), request.params.id, entity as LocalQuickBooksEntity)) }
    catch (error) { failure(response, error) }
  })
  router.get('/:id/review-drafts/:accountId', async (request, response) => {
    try { response.json(await service.reviewDraft(actor(request), request.params.id, request.params.accountId)) }
    catch (error) { failure(response, error) }
  })
  router.put('/:id/review-drafts/:accountId', async (request, response) => {
    try { response.json(await service.saveReviewDraft(actor(request), request.params.id, request.params.accountId, request.body)) }
    catch (error) { failure(response, error) }
  })
  router.get('/:id/reconciliation-history/:accountId', async (request, response) => {
    try { response.json(await service.reconciliationHistory(actor(request), request.params.id, request.params.accountId)) }
    catch (error) { failure(response, error) }
  })
  router.post('/:id/reconciliation-history/:accountId', async (request, response) => {
    try { response.json(await service.saveReconciliationPeriod(actor(request), request.params.id, request.params.accountId, request.body)) }
    catch (error) { failure(response, error) }
  })
  router.get('/:id/statement-imports/:accountId', async (request, response) => {
    try { response.json(await service.statementImports(actor(request), request.params.id, request.params.accountId)) }
    catch (error) { failure(response, error) }
  })
  router.post('/:id/statement-imports/:accountId/preview', async (request, response) => {
    try { response.json(await service.importStatement(actor(request), request.params.id, request.params.accountId, request.body, true)) }
    catch (error) { failure(response, error) }
  })
  router.post('/:id/statement-imports/:accountId', async (request, response) => {
    try { response.json(await service.importStatement(actor(request), request.params.id, request.params.accountId, request.body, false)) }
    catch (error) { failure(response, error) }
  })
  router.post('/:id/statement-imports/:accountId/match', async (request, response) => {
    try { response.json(await service.reviewStatementMatch(actor(request), request.params.id, request.params.accountId, request.body)) }
    catch (error) { failure(response, error) }
  })
  router.get('/:id/statement-reviews/:period/history', async (request, response) => {
    try { response.json(await service.statementReviewHistory(actor(request), request.params.id, request.params.period)) }
    catch (error) { failure(response, error) }
  })
  router.get('/:id/statement-reviews/:period', async (request, response) => {
    try { response.json(await service.statementReview(actor(request), request.params.id, request.params.period)) }
    catch (error) { failure(response, error) }
  })
  router.post('/:id/statement-reviews/:period/sign', async (request, response) => {
    try { response.json(await service.signStatementReview(actor(request), request.params.id, request.params.period, request.body)) }
    catch (error) { failure(response, error) }
  })
  router.post('/:id/statement-reviews/:period/reopen', async (request, response) => {
    try { response.json(await service.reopenStatementReview(actor(request), request.params.id, request.params.period, request.body)) }
    catch (error) { failure(response, error) }
  })
  router.get('/:id/report', async (request, response) => {
    const { report, start, end } = request.query
    if (typeof report !== 'string' || !Object.hasOwn(localQuickBooksReports, report)
      || typeof start !== 'string' || typeof end !== 'string') {
      return void response.status(400).json({ error: 'Select a valid Sandbox report and dates.' })
    }
    try { response.json(await service.report(actor(request), request.params.id, report as LocalQuickBooksReport, start, end)) }
    catch (error) { failure(response, error) }
  })
  return router
}
