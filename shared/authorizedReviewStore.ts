import type { FindingDecisionCommand } from './accountingWorkflowContracts.js'

/** Issued by a trusted authentication layer; never constructed from renderer input. */
declare const authenticatedActorBrand: unique symbol
export type AuthenticatedActor = { readonly [authenticatedActorBrand]: true }

export type ReviewScope = { firmId: string; companyId: string }
export type StoredReview = ReviewScope & {
  id: string
  version: number
  evidenceFingerprint: string
  decision: 'open' | 'reviewing' | 'dismissed' | 'reopened'
}
export type ReviewAudit = ReviewScope & {
  id: string
  recordId: string
  actorId: string
  action: 'review.decide'
  previousVersion: number
  resultingVersion: number
  at: string
  evidenceFingerprint: string
  previousDecision: StoredReview['decision']
  decision: FindingDecisionCommand['decision']
  reason?: string
}

export type ReviewStoreErrorCode = 'INVALID' | 'FORBIDDEN' | 'CONFLICT' | 'NOT_FOUND' | 'STORAGE_FAILURE'
export class ReviewStoreError extends Error {
  constructor(readonly code: ReviewStoreErrorCode, message: string) {
    super(message)
    this.name = 'ReviewStoreError'
  }
}

/**
 * Actor verification, active company grants and archive checks must be part of
 * the same atomic operation as evidence/version validation, mutation and audit.
 * Reads require active company access. Writes to archived companies are denied.
 * Failures never mutate records or audit, and audit entries are append-only.
 */
export interface AuthorizedReviewStore {
  read(actor: AuthenticatedActor, scope: ReviewScope, recordId: string): Promise<{ record: StoredReview; audit: ReviewAudit[] }>
  decide(actor: AuthenticatedActor, scope: ReviewScope, command: FindingDecisionCommand): Promise<{ record: StoredReview; audit: ReviewAudit }>
}
