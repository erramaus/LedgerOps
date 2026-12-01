import { randomUUID } from 'node:crypto'
import { validateFindingDecision, type FindingDecisionCommand } from '../shared/accountingWorkflowContracts.js'
import {
  ReviewStoreError,
  type AuthenticatedActor, type AuthorizedReviewStore, type ReviewAudit, type ReviewScope, type StoredReview,
} from '../shared/authorizedReviewStore.js'

/** Test fixture only. Tokens and grants are simulated; no real authentication exists. */
export function createFictionalReviewStore() {
  const firmId = 'fictional-firm'
  const companyId = 'fictional-company'
  const otherCompanyId = 'fictional-other-company'
  const recordId = 'fictional-finding'
  const otherRecordId = 'fictional-other-finding'
  const actors = new WeakMap<object, string>()
  const grants = new Map<string, Set<string>>()
  const archived = new Set<string>()
  let failNextAudit = false
  let state: { records: Map<string, StoredReview>; audit: ReviewAudit[] } = {
    records: new Map([
      [recordId, { firmId, companyId, id: recordId, version: 1, evidenceFingerprint: 'fictional-evidence', decision: 'open' }],
      [otherRecordId, { firmId, companyId: otherCompanyId, id: otherRecordId, version: 1, evidenceFingerprint: 'other-evidence', decision: 'open' }],
    ]),
    audit: [],
  }
  const scoped = (actorId: string, company: string) => JSON.stringify([actorId, firmId, company])
  const validString = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && value.length <= 200
  const actorId = (actor: AuthenticatedActor, scope: ReviewScope, write: boolean) => {
    if (!scope || !validString(scope.firmId) || !validString(scope.companyId)) throw new ReviewStoreError('INVALID', 'Invalid company scope.')
    const identity = typeof actor === 'object' && actor !== null ? actors.get(actor) : undefined
    const permissions = identity === undefined ? undefined : grants.get(scoped(identity, scope.companyId))
    if (!identity || scope.firmId !== firmId || !permissions?.has(write ? 'write' : 'read') || (write && archived.has(scope.companyId))) {
      throw new ReviewStoreError('FORBIDDEN', 'Access denied.')
    }
    return identity
  }
  const load = (scope: ReviewScope, id: string) => {
    const current = state.records.get(id)
    if (!current || current.firmId !== scope.firmId || current.companyId !== scope.companyId) throw new ReviewStoreError('NOT_FOUND', 'Review finding unavailable.')
    return current
  }
  const store: AuthorizedReviewStore = {
    async read(actor, scope, id) {
      actorId(actor, scope, false)
      if (!validString(id)) throw new ReviewStoreError('INVALID', 'Invalid record ID.')
      const current = load(scope, id)
      return structuredClone({ record: current, audit: state.audit.filter((event) => event.firmId === scope.firmId && event.companyId === scope.companyId && event.recordId === id) })
    },
    async decide(actor, scope, command) {
      const identity = actorId(actor, scope, true)
      if (!command || command.kind !== 'review.decide' || !validString(command.recordId)
        || !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 1 || command.expectedVersion >= 2147483647) {
        throw new ReviewStoreError('INVALID', 'Invalid review command.')
      }
      const current = load(scope, command.recordId)
      if (current.version !== command.expectedVersion) throw new ReviewStoreError('CONFLICT', 'Review finding changed.')
      const validation = validateFindingDecision(command, current.evidenceFingerprint)
      if (!validation.ok) throw new ReviewStoreError(validation.code, validation.message)
      const next: StoredReview = { ...current, version: current.version + 1, decision: command.decision }
      const event: ReviewAudit = {
        id: randomUUID(), firmId: scope.firmId, companyId: scope.companyId, recordId: current.id,
        actorId: identity, action: 'review.decide', previousVersion: current.version, resultingVersion: next.version,
        at: new Date().toISOString(), evidenceFingerprint: current.evidenceFingerprint,
        previousDecision: current.decision, decision: command.decision,
        ...(command.reason?.trim() ? { reason: command.reason.trim() } : {}),
      }
      if (failNextAudit) {
        failNextAudit = false
        throw new ReviewStoreError('STORAGE_FAILURE', 'Fictional audit failure; nothing was saved.')
      }
      const nextRecords = new Map(state.records)
      nextRecords.set(current.id, next)
      state = { records: nextRecords, audit: [...state.audit, event] }
      return structuredClone({ record: next, audit: event })
    },
  }
  function issue(actor: string): AuthenticatedActor {
    if (!validString(actor)) throw new Error('Invalid fictional actor.')
    const token = Object.freeze({})
    actors.set(token, actor)
    // Fixture tokens model a trusted issuer; they are not authentication credentials.
    return token as AuthenticatedActor
  }
  return {
    store, issue,
    grant: (actor: string, company: string, permissions: ('read' | 'write')[]) => grants.set(scoped(actor, company), new Set(permissions)),
    revoke: (actor: string, company: string) => grants.delete(scoped(actor, company)),
    archive: (company: string) => archived.add(company),
    failNextAudit: () => { failNextAudit = true },
    fixture: { firmId, companyId, otherCompanyId, recordId, otherRecordId },
  }
}
