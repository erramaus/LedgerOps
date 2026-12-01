import { validateJournalInput, type DemoJournalEntryInput } from './demoJournalEntries.js'
import type { LedgerAccountDef } from './accounting.js'
import { isWritableFirmRequestStatus, type FirmRequestStatus } from './firmClientRequests.js'
import { validateCompletion, type CalcOptions, type ReconciliationRecord } from './reconciliation.js'
import { buildChecklist, isSignoffStep, type MonthEndInputs, type SignoffStep } from './monthEnd.js'

/**
 * Proposed contracts only. Context is supplied by a trusted authorization layer,
 * never by the renderer. These declarations do not authorize or execute writes.
 */
export type WorkflowContext = { firmId: string; companyId: string; actorId: string }
export type WorkflowPermission =
  | 'transaction.categorize' | 'journal.draft' | 'reconciliation.complete'
  | 'month-end.signoff' | 'client-request.status' | 'review.decide'
export type WorkflowCommandBase = {
  /** Existing stable ID. IDs and their source-specific mappings must not be regenerated on edit. */
  recordId: string
  /** Version of an existing record; creation requires a separate contract. */
  expectedVersion: number
}
export type CategorizationCommand = WorkflowCommandBase & {
  kind: 'transaction.categorize'
  changes: { lineId: string; accountId: string }[]
}
export type JournalDraftCommand = WorkflowCommandBase & {
  kind: 'journal.draft'
  input: DemoJournalEntryInput
}
export type ReconciliationCompletionCommand = WorkflowCommandBase & { kind: 'reconciliation.complete' }
export type MonthEndSignoffCommand = WorkflowCommandBase & {
  kind: 'month-end.signoff'
  step: SignoffStep
  expectedEvidenceFingerprint: string
  note: string
}
export type RequestStatusCommand = WorkflowCommandBase & {
  kind: 'client-request.status'
  status: Exclude<FirmRequestStatus, 'Completed'>
}
export type FindingDecisionCommand = WorkflowCommandBase & {
  kind: 'review.decide'
  decision: 'reviewing' | 'dismissed' | 'reopened'
  expectedEvidenceFingerprint: string
  reason?: string
}
export type AccountingWorkflowCommand =
  | CategorizationCommand | JournalDraftCommand | ReconciliationCompletionCommand
  | MonthEndSignoffCommand | RequestStatusCommand | FindingDecisionCommand

export type OwnedVersion = { firmId: string; companyId: string; recordId: string; version: number }
export type WorkflowAuditEvent = {
  id: string
  firmId: string
  companyId: string
  recordId: string
  actorId: string
  operation: WorkflowPermission
  previousVersion: number
  resultingVersion: number
  occurredAt: string
  /** Evidence, reason and before/after details appropriate to the operation. */
  details: Readonly<Record<string, unknown>>
}
export type WorkflowResult =
  | { ok: true; recordId: string; version: number; auditId: string }
  | { ok: false; code: 'INVALID' | 'FORBIDDEN' | 'CONFLICT' | 'NOT_FOUND' | 'UNAVAILABLE'; message: string }

/**
 * Proposed adapter obligations: recheck active firm/company membership, actor
 * permission, archive state, record ownership and version atomically with
 * current evidence; commit the mutation and immutable audit event together.
 * PostgreSQL implementations must retain their membership locks and rollback.
 * A command ID/idempotency and sync protocol have not been defined.
 */
export interface AccountingWorkflowAdapter {
  execute(context: WorkflowContext, command: AccountingWorkflowCommand): Promise<WorkflowResult>
}

export type PreflightResult = { ok: true } | { ok: false; code: 'INVALID' | 'CONFLICT'; message: string }
const invalid = (message: string): PreflightResult => ({ ok: false, code: 'INVALID', message })
const conflict = (message: string): PreflightResult => ({ ok: false, code: 'CONFLICT', message })
const text = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit
const version = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value < 2147483647

/** Snapshot check only; it is not permission verification or an atomic write. */
export function checkOwnedVersion(context: WorkflowContext, command: WorkflowCommandBase, record: OwnedVersion): PreflightResult {
  if (!text(context.firmId, 200) || !text(context.companyId, 200) || !text(context.actorId, 200)
    || !text(command.recordId, 300) || !version(command.expectedVersion)) return invalid('Invalid context, record ID or expected version.')
  if (record.firmId !== context.firmId || record.companyId !== context.companyId || record.recordId !== command.recordId || record.version !== command.expectedVersion) {
    return conflict('Record is unavailable or has changed.')
  }
  return { ok: true }
}

/** Structural checks only. Authoritative accounts, lines, totals and source-specific rules must be rechecked by the adapter. */
export function validateCategorization(command: CategorizationCommand): PreflightResult {
  if (!Array.isArray(command.changes) || command.changes.length < 1 || command.changes.length > 100
    || command.changes.some((change) => !change || !text(change.lineId, 200) || !text(change.accountId, 200))
    || new Set(command.changes.map((change) => change.lineId)).size !== command.changes.length) return invalid('Invalid line changes.')
  return { ok: true }
}

/** Input must already be shape-validated; shared journal validation checks the company chart and balance. */
export function validateJournalDraft(input: DemoJournalEntryInput, accounts: LedgerAccountDef[], demoClientId: string): PreflightResult {
  const errors = validateJournalInput(input, accounts, demoClientId)
  return Object.keys(errors).length ? invalid(Object.values(errors).join(' ')) : { ok: true }
}

/** Input and previous/source data must be freshly loaded by the adapter, not supplied by the UI. */
export function validateReconciliationCompletion(record: ReconciliationRecord, options: CalcOptions): PreflightResult {
  const result = validateCompletion(record, options)
  return result.ok ? { ok: true } : invalid(result.blocking.map((issue) => issue.message).join(' '))
}

/** Rebuild the checklist from authoritative evidence; never trust a renderer-provided checklist. */
export function validateMonthEndSignoff(command: MonthEndSignoffCommand, inputs: MonthEndInputs): PreflightResult {
  if (!isSignoffStep(command.step) || !text(command.expectedEvidenceFingerprint, 300)
    || typeof command.note !== 'string' || command.note.length > 1000) return invalid('Invalid signoff details.')
  if (inputs.closing) return conflict('Closed periods cannot be signed off.')
  const item = buildChecklist(inputs).items.find((step) => step.id === command.step)
  const signoff = item?.signoff
  if (!signoff?.allowed) return invalid('This signoff is not currently available.')
  if (signoff.fingerprint !== command.expectedEvidenceFingerprint) return conflict('Evidence has changed.')
  if ((signoff.noteRequired || signoff.exceptions.length > 0) && command.note.trim().length < 5) return invalid('An explanation is required.')
  return { ok: true }
}

export function validateRequestStatus(command: { status: unknown }): PreflightResult {
  return isWritableFirmRequestStatus(command.status) ? { ok: true } : invalid('Request status is not supported.')
}

/** Resolution is derived from source evidence, not a user-selected "resolved" status. */
export function validateFindingDecision(command: FindingDecisionCommand, currentEvidenceFingerprint: string): PreflightResult {
  if (!['reviewing', 'dismissed', 'reopened'].includes(command.decision)
    || !text(command.expectedEvidenceFingerprint, 128)
    || !text(currentEvidenceFingerprint, 128)
    || (command.reason !== undefined && (typeof command.reason !== 'string' || command.reason.length > 2000))) return invalid('Invalid review decision.')
  if (command.expectedEvidenceFingerprint !== currentEvidenceFingerprint) return conflict('Finding evidence has changed.')
  if (command.decision === 'dismissed' && !text(command.reason, 2000)) return invalid('A dismissal reason is required.')
  return { ok: true }
}
