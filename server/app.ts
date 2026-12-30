import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import cors from 'cors'
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express'
import session from 'express-session'
import type { AuthProvider, LoginTransaction } from './authProvider.js'
import {
  LOGIN_TRANSACTION_TTL_MS,
  QUICKBOOKS_STATE_TTL_MS,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  type AppConfig,
} from './config.js'
import type * as quickbooksModule from './quickbooks.js'
import { TransactionUpdateError } from './transactionLines.js'
import { createReconciliationRouter } from './reconciliations.js'
import { MemoryReconciliationStore, type ReconciliationStore } from './reconciliationStore.js'
import { createMonthEndRouter } from './monthEnd.js'
import { MemoryMonthEndStore, type MonthEndStore } from './monthEndStore.js'
import { createDemoEntryRouter } from './demoEntries.js'
import { MemoryDemoEntryStore, type DemoEntryStore } from './demoEntryStore.js'
import { createDemoJournalRouter } from './demoJournals.js'
import { MemoryDemoJournalStore, type DemoJournalStore } from './demoJournalStore.js'
import { createDemoPaymentRouter } from './demoPayments.js'
import { MemoryDemoPaymentStore, type DemoPaymentStore } from './demoPaymentStore.js'
import { createDemoWorkpaperRouter } from './demoWorkpapers.js'
import { MemoryDemoWorkpaperStore, type DemoWorkpaperStore } from './demoWorkpaperStore.js'
import { createDemoResetRouter, MemoryDemoResetRepository, type DemoResetRepository } from './demoReset.js'
import { createReviewDecisionRouter } from './reviewDecisions.js'
import { MemoryReviewDecisionStore, type ReviewDecisionStore } from './reviewDecisionStore.js'
import { MemoryAutomationRuleStore, type AutomationRuleStore } from './automationRuleStore.js'
import { createAutomationRuleRouter } from './automationRules.js'
import { MemoryClientRequestStore, type ClientRequestStore } from './clientRequestStore.js'
import { createClientRequestRouter } from './clientRequests.js'
import { createFirmClientRequestRouter } from './firmClientRequests.js'
import type { FirmClientRequestStore } from '../shared/firmClientRequests.js'
import { createCompanyManagementRouter, type CompanyManagementStore } from './companyManagement.js'
import { createLocalClientManagementRouter, type LocalClientManagementStore } from './localClientManagement.js'
import { createLocalQuickBooksRouter } from './localQuickBooksApi.js'
import type { LocalQuickBooksService } from './localQuickBooks.js'
import { createDemoTransactionRegistryRouter } from './transactionRegistry.js'
import type { QuickBooksReportKey } from './quickbooks.js'
import { isValidIsoDate } from '../shared/period.js'
import type { FirmStore } from './firmStore.js'
import { resolveOwnerMembership } from './ownerMembership.js'
import { createCompanyLedgerApiRouter, type CompanyLedgerApiService } from './companyLedgerApi.js'
import { companyLedgerActorFromSession, CompanyLedgerServiceError, type PostgresCompanyLedgerService } from './companyLedgerService.js'

const REPORT_KEYS: QuickBooksReportKey[] = ['profit-loss', 'balance-sheet', 'cash-flow', 'trial-balance', 'general-ledger', 'ar-aging', 'ap-aging']

export type QuickBooksGateway = typeof quickbooksModule

declare module 'express-session' {
  interface SessionData {
    user?: { sub: string; email: string; name?: string }
    ownerIdentity?: { issuer: string; firmId: string; userId: string }
    authenticatedAt?: number
    csrfToken?: string
    loginTransaction?: LoginTransaction & { createdAt: number }
    quickBooksOAuth?: { state: string; createdAt: number }
    localQuickBooksOAuth?: { state: string; nonce: string; createdAt: number; firmId: string; userId: string; companyId: string }
  }
}

export type AppDependencies = {
  config: AppConfig
  quickbooks: QuickBooksGateway
  /** Authentication requires the provider, session store, and firm store. */
  authProvider?: AuthProvider
  sessionStore?: session.Store
  firmStore?: Pick<FirmStore, 'activeFirmMemberships'>
  reconciliationStore?: ReconciliationStore
  monthEndStore?: MonthEndStore
  demoEntryStore?: DemoEntryStore
  demoJournalStore?: DemoJournalStore
  demoPaymentStore?: DemoPaymentStore
  demoWorkpaperStore?: DemoWorkpaperStore
  demoResetRepository?: DemoResetRepository
  reviewDecisionStore?: ReviewDecisionStore
  automationRuleStore?: AutomationRuleStore
  clientRequestStore?: ClientRequestStore
  firmClientRequestStore?: FirmClientRequestStore
  companyManagementStore?: CompanyManagementStore
  localLedger?: { service: CompanyLedgerApiService; companyId: string }
  localClientManagement?: { store: LocalClientManagementStore; service: Pick<PostgresCompanyLedgerService, 'provisionPeriods'> }
  localQuickBooks?: LocalQuickBooksService
  now?: () => number
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function safeEqual(left: unknown, right: unknown) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest()
  return crypto.timingSafeEqual(digest(left), digest(right))
}

const saveSession = (request: Request) =>
  new Promise<void>((resolve, reject) => request.session.save((error) => (error ? reject(error) : resolve())))

const regenerateSession = (request: Request) =>
  new Promise<void>((resolve, reject) => request.session.regenerate((error) => (error ? reject(error) : resolve())))

const destroySession = (request: Request) =>
  new Promise<void>((resolve, reject) => request.session.destroy((error) => (error ? reject(error) : resolve())))

export function createApp(dependencies: AppDependencies) {
  const { config, quickbooks, authProvider, sessionStore, firmStore } = dependencies
  const now = dependencies.now ?? Date.now
  const authReady = Boolean(authProvider && sessionStore && firmStore && config.sessionSecret)
  const cookieName = config.production ? '__Host-ledgerops.sid' : 'ledgerops.sid'
  const cookieOptions = { httpOnly: true, secure: config.production, sameSite: 'lax' as const, path: '/' }
  const devBypass =
    config.devBypassAuth === true && !config.production && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(config.appOrigin)
  if (dependencies.localLedger && (config.production || process.env.NODE_ENV === 'production' || devBypass || !/^http:\/\/localhost(:\d+)?$/.test(config.appOrigin))) {
    throw new Error('The local ledger requires a localhost development server without authentication bypass.')
  }
  if (dependencies.localQuickBooks && (!dependencies.localLedger || !dependencies.localClientManagement || !authReady)) {
    throw new Error('Local QuickBooks requires authenticated local client management.')
  }
  const bypassSecret = config.sessionSecret ?? crypto.randomBytes(32).toString('hex')
  const app = express()

  app.disable('x-powered-by')
  // Render terminates TLS one hop in front of the app; required for Secure cookies.
  if (config.production) app.set('trust proxy', 1)

  app.use(cors({ origin: (origin, callback) => callback(null, !origin || config.corsOrigins.has(origin)) }))
  if (dependencies.localQuickBooks) app.use('/api/local-quickbooks', express.json({ limit: '512kb' }))
  app.use(express.json())
  app.use('/api', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    next()
  })

  if (authReady || devBypass) {
    app.use(
      session({
        name: cookieName,
        secret: authReady ? config.sessionSecret! : bypassSecret,
        store: authReady ? sessionStore : (sessionStore ?? new session.MemoryStore()),
        resave: false,
        saveUninitialized: false,
        rolling: true,
        cookie: { ...cookieOptions, maxAge: SESSION_IDLE_MS },
      }),
    )
  }

  const hasRealSession = (request: Request) => {
    const current = request.session
    return Boolean(current?.user && current.ownerIdentity && current.authenticatedAt && now() - current.authenticatedAt < SESSION_ABSOLUTE_MS)
  }

  const activeSessionOwner = async (request: Request) => {
    if (!hasRealSession(request) || !firmStore) return false
    const user = request.session.user!
    const binding = request.session.ownerIdentity!
    const owner = await resolveOwnerMembership(firmStore, { issuer: binding.issuer, subject: user.sub })
    return Boolean(owner && owner.firmId === binding.firmId && owner.userId === binding.userId)
  }

  /** Re-verified on every request: the bypass only serves connections that originate on this machine, addressed to it. */
  const isLocalRequest = (request: Request) => {
    const address = request.socket.remoteAddress ?? ''
    const loopback = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
    const host = (request.get('host') ?? '').replace(/:\d+$/, '')
    return loopback && ['localhost', '127.0.0.1', '[::1]'].includes(host) && !request.get('x-forwarded-for')
  }
  const bypassActive = (request: Request) => devBypass && Boolean(request.session) && isLocalRequest(request) && !hasRealSession(request)

  const requireAuth: RequestHandler = async (request, response, next) => {
    const current = request.session
    try {
      if (await activeSessionOwner(request)) return next()
    } catch {
      console.error('[auth] unable to verify owner membership; database details suppressed.')
      return response.status(503).json({ error: 'Unable to verify membership.' })
    }
    const finish = () => response.status(401).json({ error: 'Authentication required.' })
    if (current?.user) destroySession(request).then(finish, finish)
    else finish()
  }

  /** Demo-only routes: a real session, or (local development only) the bypass. Never used for QuickBooks. */
  const requireDemoAuth: RequestHandler = (request, response, next) => {
    if (bypassActive(request)) {
      request.session.csrfToken ??= crypto.randomBytes(32).toString('hex')
      response.locals.devBypass = true
      return next()
    }
    requireAuth(request, response, next)
  }

  const requireCsrf: RequestHandler = (request, response, next) => {
    if (SAFE_METHODS.has(request.method)) return next()
    const origin = request.get('origin')
    if ((origin && origin !== config.appOrigin) || !safeEqual(request.get('x-csrf-token'), request.session?.csrfToken)) {
      return response.status(403).json({ error: 'Invalid CSRF token.' })
    }
    next()
  }

  const landingPath = dependencies.localLedger ? '/LedgerOps/' : '/'
  const redirectWithError = (response: Response, parameter: string, value: string) =>
    response.redirect(`${config.appOrigin}${landingPath}?${parameter}=${value}`)

  // --- Public routes ---------------------------------------------------------------------------

  app.get('/api/health', (_request, response) => {
    response.json({ status: 'ok', service: 'LedgerOps API' })
  })

  app.get('/api/auth/session', async (request, response) => {
    if (bypassActive(request)) {
      request.session.csrfToken ??= crypto.randomBytes(32).toString('hex')
      return response.json({
        configured: true,
        authenticated: true,
        devBypass: true,
        user: { sub: 'dev-bypass', email: 'dev-bypass@localhost', name: 'Local development (auth bypass)' },
        csrfToken: request.session.csrfToken,
      })
    }
    if (!authReady) return response.json({ configured: false, authenticated: false })
    const current = request.session
    try {
      if (!await activeSessionOwner(request)) return response.json({ configured: true, authenticated: false })
    } catch {
      console.error('[auth] unable to verify owner membership; database details suppressed.')
      return response.status(503).json({ error: 'Unable to verify membership.' })
    }
    response.json({ configured: true, authenticated: true, user: current.user, csrfToken: current.csrfToken })
  })

  app.get('/api/auth/login', async (request, response) => {
    if (!authReady) return response.status(503).json({ error: 'Sign-in is not configured.' })
    try {
      await regenerateSession(request)
      const { url, transaction } = await authProvider!.beginLogin()
      request.session.loginTransaction = { ...transaction, createdAt: now() }
      await saveSession(request)
      response.redirect(url)
    } catch (error) {
      console.error('[auth] unable to start login:', error instanceof Error ? error.message : error)
      response.status(502).json({ error: 'Unable to reach the identity provider.' })
    }
  })

  app.get('/api/auth/callback', async (request, response) => {
    if (!authReady) return response.status(503).json({ error: 'Sign-in is not configured.' })
    // Consume the transaction first so a replayed callback can never succeed.
    const transaction = request.session.loginTransaction
    delete request.session.loginTransaction
    try {
      await saveSession(request)
    } catch {
      return redirectWithError(response, 'auth_error', 'invalid_request')
    }

    const { state, code } = request.query
    if (
      !transaction ||
      now() - transaction.createdAt > LOGIN_TRANSACTION_TTL_MS ||
      typeof code !== 'string' ||
      !safeEqual(state, transaction.state)
    ) {
      return redirectWithError(response, 'auth_error', 'invalid_request')
    }

    try {
      const identity = await authProvider!.completeLogin(new URL(request.originalUrl, config.appOrigin), transaction)
      const email = identity.email.trim().toLowerCase()
      if (!identity.emailVerified || !config.allowedEmails.has(email)) {
        console.warn('[auth] sign-in denied for an account that is not authorized.')
        return redirectWithError(response, 'auth_error', 'not_authorized')
      }
      const owner = await resolveOwnerMembership(firmStore!, { issuer: identity.issuer, subject: identity.subject })
      if (!owner) {
        console.warn('[auth] sign-in denied: no unambiguous active owner membership.')
        return redirectWithError(response, 'auth_error', 'not_authorized')
      }
      // A fresh session id on privilege change prevents session fixation.
      await regenerateSession(request)
      request.session.user = { sub: identity.subject, email, name: identity.name }
      request.session.ownerIdentity = { issuer: identity.issuer, firmId: owner.firmId, userId: owner.userId }
      request.session.authenticatedAt = now()
      request.session.csrfToken = crypto.randomBytes(32).toString('hex')
      await saveSession(request)
      response.redirect(`${config.appOrigin}${landingPath}`)
    } catch {
      console.error('[auth] sign-in failed; identity and database details suppressed.')
      redirectWithError(response, 'auth_error', 'sign_in_failed')
    }
  })

  app.post('/api/auth/logout', requireAuth, requireCsrf, async (request, response) => {
    try {
      await destroySession(request)
    } catch {
      return response.status(500).json({ error: 'Unable to sign out.' })
    }
    response.clearCookie(cookieName, cookieOptions)
    response.status(204).end()
  })

  // --- QuickBooks routes: every route registered below is behind authentication and CSRF -------

  const router = express.Router()
  app.use('/api/quickbooks', requireAuth, requireCsrf, router)
  // Bypass sessions never receive QuickBooks access: these routers get a gateway that refuses every call.
  const blockedQuickBooks = new Proxy({}, {
    get: () => async () => {
      throw new Error('QuickBooks requires a real signed-in session; the local development bypass does not grant it.')
    },
  }) as QuickBooksGateway
  const bypassSwitch = (real: RequestHandler, bypassed: RequestHandler): RequestHandler =>
    (request, response, next) => (bypassActive(request) ? bypassed : real)(request, response, next)
  const reconciliationStore = dependencies.reconciliationStore ?? new MemoryReconciliationStore()
  const monthEndStore = dependencies.monthEndStore ?? new MemoryMonthEndStore()
  app.use('/api/reconciliations', requireDemoAuth, requireCsrf, bypassSwitch(
    createReconciliationRouter({ store: reconciliationStore, quickbooks, now }),
    createReconciliationRouter({ store: reconciliationStore, quickbooks: blockedQuickBooks, now }),
  ))
  app.use('/api/month-end', requireDemoAuth, requireCsrf, bypassSwitch(
    createMonthEndRouter({ store: monthEndStore, reconciliations: reconciliationStore, quickbooks, now }),
    createMonthEndRouter({ store: monthEndStore, reconciliations: reconciliationStore, quickbooks: blockedQuickBooks, now }),
  ))
  const demoEntryStore = dependencies.demoEntryStore ?? new MemoryDemoEntryStore()
  const demoJournalStore = dependencies.demoJournalStore ?? new MemoryDemoJournalStore()
  const demoPaymentStore = dependencies.demoPaymentStore ?? new MemoryDemoPaymentStore()
  app.use('/api/transaction-registry/demo', requireDemoAuth, requireCsrf, createDemoTransactionRegistryRouter(demoEntryStore, demoPaymentStore))
  app.use('/api/transaction-registry/quickbooks', requireAuth, requireCsrf, (_request, response) => {
    response.status(501).json({ error: 'QuickBooks registry lookup is not supported. Use the existing authenticated QuickBooks integration.' })
  })
  app.use('/api/transaction-registry', requireDemoAuth, requireCsrf, (_request, response) => {
    response.status(400).json({ error: 'Unsupported transaction registry source or operation.' })
  })
  const demoWorkpaperStore = dependencies.demoWorkpaperStore ?? new MemoryDemoWorkpaperStore()
  app.use('/api/demo-entries', requireDemoAuth, requireCsrf, createDemoEntryRouter({ store: demoEntryStore, reconciliations: reconciliationStore, monthEnd: monthEndStore, now }))
  app.use('/api/demo-journals', requireDemoAuth, requireCsrf, createDemoJournalRouter({ store: demoJournalStore, monthEnd: monthEndStore, now }))
  app.use('/api/demo-payments', requireDemoAuth, requireCsrf, createDemoPaymentRouter({ store: demoPaymentStore, reconciliations: reconciliationStore, monthEnd: monthEndStore, now }))
  app.use('/api/demo-workpapers', requireDemoAuth, requireCsrf, createDemoWorkpaperRouter({ store: demoWorkpaperStore, now }))
  const demoResetRepository = dependencies.demoResetRepository ?? new MemoryDemoResetRepository({ entries: demoEntryStore, journals: demoJournalStore, payments: demoPaymentStore, workpapers: demoWorkpaperStore, reconciliations: reconciliationStore, monthEnd: monthEndStore })
  app.use('/api/demo-reset', requireDemoAuth, requireCsrf, createDemoResetRouter(demoResetRepository))
  const reviewDecisionStore = dependencies.reviewDecisionStore ?? new MemoryReviewDecisionStore()
  app.use('/api/review-decisions/demo', requireDemoAuth, requireCsrf, createReviewDecisionRouter({ source: 'demo', store: reviewDecisionStore, now }))
  app.use('/api/review-decisions/quickbooks', requireAuth, requireCsrf, createReviewDecisionRouter({ source: 'quickbooks', store: reviewDecisionStore, now }))
  const automationRuleStore = dependencies.automationRuleStore ?? new MemoryAutomationRuleStore()
  app.use('/api/automation/demo', requireDemoAuth, requireCsrf, createAutomationRuleRouter('demo', automationRuleStore))
  app.use('/api/automation/quickbooks', requireAuth, requireCsrf, createAutomationRuleRouter('quickbooks', automationRuleStore))
  const clientRequestStore = dependencies.clientRequestStore ?? new MemoryClientRequestStore()
  app.use('/api/client-requests/demo', requireDemoAuth, requireCsrf, createClientRequestRouter('demo', clientRequestStore))
  app.use('/api/client-requests/quickbooks', requireAuth, requireCsrf, createClientRequestRouter('quickbooks', clientRequestStore))
  app.use('/api/company-requests', requireAuth, requireCsrf, createFirmClientRequestRouter(dependencies.firmClientRequestStore))
  app.use('/api/companies', requireAuth, requireCsrf, createCompanyManagementRouter(dependencies.companyManagementStore))
  if (dependencies.localLedger) {
    const { service, companyId } = dependencies.localLedger
    app.get('/api/local-ledger/company', requireAuth, async (request, response) => {
      try {
        await service.listAccounts(companyLedgerActorFromSession(request.session), companyId)
        response.json({ id: companyId, name: 'Fictional development company' })
      } catch (error) {
        console.error('[local ledger] company access failed; details suppressed.')
        if (error instanceof CompanyLedgerServiceError) {
          response.status(error.code === 'UNAVAILABLE' ? 503 : 403).json({ error: error.message })
        } else {
          response.status(500).json({ error: 'Unable to load the local company.' })
        }
      }
    })
    app.use('/api/ledger', requireAuth, requireCsrf, createCompanyLedgerApiRouter(service, { appOrigin: config.appOrigin, localAccountManagement: true }))
    if (dependencies.localClientManagement) {
      app.use('/api/local-ledger/clients', requireAuth, requireCsrf, async (request, response, next) => {
        try {
          if (!await activeSessionOwner(request)) {
            response.status(403).json({ error: 'Client management access was denied.' })
            return
          }
          next()
        } catch {
          console.error('[local clients] owner verification failed; details suppressed.')
          response.status(503).json({ error: 'Client management authorization is unavailable.' })
        }
      }, createLocalClientManagementRouter(
        dependencies.localClientManagement.store,
        dependencies.localClientManagement.service,
      ))
    }
    if (dependencies.localQuickBooks) {
      app.use('/api/local-quickbooks', requireAuth, requireCsrf, async (request, response, next) => {
        try {
          if (!await activeSessionOwner(request)) return void response.status(403).json({ error: 'Client access was denied.' })
          next()
        } catch {
          console.error('[local QuickBooks] owner verification failed; details suppressed.')
          response.status(503).json({ error: 'Client authorization is unavailable.' })
        }
      }, createLocalQuickBooksRouter(dependencies.localQuickBooks, now))
    }
  }

  const fail = (response: Response, error: unknown, fallback: string) =>
    response.status(400).json({ error: error instanceof Error ? error.message : fallback })

  router.post('/connect', async (request, response) => {
    try {
      const state = crypto.randomBytes(32).toString('hex')
      // Generate the URL first so a configuration error does not leave an unused pending state.
      const authorizationUrl = quickbooks.createAuthorizationUrl(state)
      request.session.quickBooksOAuth = { state, createdAt: now() }
      await saveSession(request)
      console.info('[QuickBooks OAuth URL diagnostics]', {
        ...quickbooks.getAuthorizationUrlDiagnostics(authorizationUrl),
        ...quickbooks.getConfigurationDiagnostics(),
      })
      response.json({ authorizationUrl })
    } catch (error) {
      console.error('[QuickBooks OAuth URL diagnostics]', quickbooks.getConfigurationDiagnostics())
      response.status(500).json({
        error: error instanceof Error ? error.message : 'Unable to start QuickBooks connection.',
        diagnostics: quickbooks.getConfigurationDiagnostics(),
      })
    }
  })

  router.get('/callback', async (request, response) => {
    // Consume the pending state before anything else so a replayed callback can never succeed.
    const pending = request.session.quickBooksOAuth
    delete request.session.quickBooksOAuth
    try {
      await saveSession(request)
    } catch {
      return redirectWithError(response, 'quickbooks', 'error')
    }

    const { code, state, realmId, error } = request.query
    if (
      error ||
      !pending ||
      now() - pending.createdAt > QUICKBOOKS_STATE_TTL_MS ||
      typeof code !== 'string' ||
      typeof realmId !== 'string' ||
      !safeEqual(state, pending.state)
    ) {
      return redirectWithError(response, 'quickbooks', 'error')
    }

    try {
      await quickbooks.exchangeCode(code, realmId)
      redirectWithError(response, 'quickbooks', 'connected')
    } catch (exchangeError) {
      console.error('[QuickBooks OAuth] token exchange failed:', exchangeError instanceof Error ? exchangeError.message : exchangeError)
      redirectWithError(response, 'quickbooks', 'error')
    }
  })

  router.get('/status', (_request, response) => {
    response.json(quickbooks.getConnectionStatus())
  })

  router.get('/company', async (_request, response) => {
    try {
      response.json(await quickbooks.getCompanyInfo())
    } catch (error) {
      fail(response, error, 'Unable to load company information.')
    }
  })

  router.get('/transactions', async (_request, response) => {
    try {
      response.json({ transactions: await quickbooks.getTransactions() })
    } catch (error) {
      fail(response, error, 'Unable to load QuickBooks transactions.')
    }
  })

  router.post('/transactions/:transactionType/:transactionId/lines', async (request, response) => {
    const { syncToken, expectedTotal, changes } = request.body ?? {}
    const validChanges =
      Array.isArray(changes) &&
      changes.length > 0 &&
      changes.length <= 50 &&
      changes.every((change: unknown) => {
        const { lineId, accountId } = (change ?? {}) as Record<string, unknown>
        return typeof lineId === 'string' && /^[\w-]{1,40}$/.test(lineId) && typeof accountId === 'string' && /^\d{1,20}$/.test(accountId)
      })
    if (typeof syncToken !== 'string' || !syncToken || typeof expectedTotal !== 'number' || !Number.isFinite(expectedTotal) || !validChanges) {
      return response.status(400).json({ error: 'A SyncToken, the expected total and at least one line change are required.', code: 'INVALID' })
    }
    try {
      const transaction = await quickbooks.updateTransactionLines({
        transactionType: String(request.params.transactionType),
        transactionId: String(request.params.transactionId),
        syncToken,
        expectedTotal,
        changes: changes.map((change: { lineId: string; accountId: string }) => ({ lineId: change.lineId, accountId: change.accountId })),
      })
      response.json({ transaction })
    } catch (error) {
      if (error instanceof TransactionUpdateError) return response.status(error.status).json({ error: error.message, code: error.code })
      console.error('[QuickBooks] line update failed:', error instanceof Error ? error.message : error)
      response.status(500).json({ error: 'Unable to update the QuickBooks transaction. Nothing was confirmed; reload it to check.', code: 'UNEXPECTED' })
    }
  })

  // Read-only: the register of one account through a date, with a completeness verdict.
  router.get('/reconciliation/:accountId', async (request, response) => {
    const through = typeof request.query.through === 'string' ? request.query.through : ''
    try {
      response.json(await quickbooks.getReconciliationData(String(request.params.accountId), through))
    } catch (error) {
      fail(response, error, 'Unable to read QuickBooks transactions for reconciliation.')
    }
  })

  router.get('/accounts', async (_request, response) => {
    try {
      response.json({ accounts: await quickbooks.getAccounts() })
    } catch (error) {
      fail(response, error, 'Unable to load QuickBooks accounts.')
    }
  })

  router.get('/customers', async (_request, response) => {
    try {
      response.json({ customers: await quickbooks.getCustomers() })
    } catch (error) {
      fail(response, error, 'Unable to load QuickBooks customers.')
    }
  })

  router.get('/vendors', async (_request, response) => {
    try {
      response.json({ vendors: await quickbooks.getVendors() })
    } catch (error) {
      fail(response, error, 'Unable to load QuickBooks vendors.')
    }
  })

  router.get('/invoices', async (_request, response) => {
    try {
      response.json({ invoices: await quickbooks.getInvoices() })
    } catch (error) {
      fail(response, error, 'Unable to load QuickBooks invoices.')
    }
  })

  router.get('/bills', async (_request, response) => {
    try {
      response.json({ bills: await quickbooks.getBills() })
    } catch (error) {
      fail(response, error, 'Unable to load QuickBooks bills.')
    }
  })

  // Read-only: one report for exact dates, passed through from QuickBooks untouched.
  router.get('/report-data/:report', async (request, response) => {
    const report = String(request.params.report)
    const start = typeof request.query.start === 'string' ? request.query.start : ''
    const end = typeof request.query.end === 'string' ? request.query.end : ''
    if (!REPORT_KEYS.includes(report as QuickBooksReportKey)) return response.status(404).json({ error: 'Unsupported QuickBooks report.' })
    if (!isValidIsoDate(end) || (report !== 'ar-aging' && report !== 'ap-aging' && (!isValidIsoDate(start) || start > end))) return response.status(400).json({ error: 'Valid report dates are required.' })
    try {
      response.json({ report: await quickbooks.getReportData(report as QuickBooksReportKey, start, end) })
    } catch (error) {
      fail(response, error, 'Unable to load QuickBooks report.')
    }
  })

  // Read-only: whether the page-limited list endpoints hold everything QuickBooks has.
  router.get('/list-completeness', async (_request, response) => {
    try {
      response.json(await quickbooks.getListCompleteness())
    } catch (error) {
      fail(response, error, 'Unable to check that the QuickBooks lists are complete.')
    }
  })

  router.get('/reports/:report', async (request, response) => {
    const report = request.params.report
    if (report !== 'profit-loss' && report !== 'balance-sheet' && report !== 'cash-flow') return response.status(404).json({ error: 'Unsupported QuickBooks report.' })
    const period = typeof request.query.period === 'string' ? request.query.period : 'This Month'
    try {
      response.json(await quickbooks.getFinancialReport(report, period))
    } catch (error) {
      fail(response, error, 'Unable to load QuickBooks report.')
    }
  })

  // --- Unknown API paths, then the single-page app -----------------------------------------------

  app.use('/api', (_request, response) => {
    response.status(404).json({ error: 'Not found.' })
  })

  if (fs.existsSync(path.join(config.webRoot, 'index.html'))) {
    app.use(
      express.static(config.webRoot, {
        index: false,
        setHeaders: (response, filePath) => {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) response.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
        },
      }),
    )
    // Extensionless GET/HEAD page requests get the SPA shell; /api never reaches here.
    app.use((request: Request, response: Response, next: NextFunction) => {
      const isPageRequest = (request.method === 'GET' || request.method === 'HEAD') && !path.extname(request.path) && request.accepts('html')
      if (!isPageRequest) return next()
      response.setHeader('Cache-Control', 'no-cache')
      response.sendFile(path.join(config.webRoot, 'index.html'))
    })
  } else {
    console.warn('dist-render not found; serving the API only. Run `npm run build` first.')
  }

  return app
}
