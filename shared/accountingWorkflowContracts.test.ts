import { describe, expect, it } from 'vitest'
import {
  checkOwnedVersion, validateCategorization, validateFindingDecision, validateJournalDraft,
  validateMonthEndSignoff, validateReconciliationCompletion, validateRequestStatus,
  type CategorizationCommand, type FindingDecisionCommand, type MonthEndSignoffCommand, type RequestStatusCommand,
} from './accountingWorkflowContracts.js'
import { DEMO_CLIENT_ID } from './demoBooks.js'
import { journalAccounts } from './demoJournalEntries.js'
import { buildDemoReconciliations, demoMonthEndInputs } from './demoMonthEnd.js'
import { buildChecklist, type SignoffStep } from './monthEnd.js'

const context = { firmId: 'fictional-firm', companyId: 'fictional-company', actorId: 'fictional-actor' }
const record = { firmId: context.firmId, companyId: context.companyId, recordId: 'fictional-record', version: 3 }
const base = { recordId: record.recordId, expectedVersion: record.version }

describe('proposed accounting workflow contract preflights', () => {
  it('rejects mismatched firm, company, record, stale versions and invalid context', () => {
    expect(checkOwnedVersion(context, base, record)).toEqual({ ok: true })
    for (const altered of [
      { ...record, firmId: 'other' }, { ...record, companyId: 'other' },
      { ...record, recordId: 'other' }, { ...record, version: 4 },
    ]) expect(checkOwnedVersion(context, base, altered)).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect(checkOwnedVersion(context, { ...base, expectedVersion: 0 }, record)).toMatchObject({ ok: false, code: 'INVALID' })
    expect(checkOwnedVersion({ ...context, actorId: '' }, base, record)).toMatchObject({ ok: false, code: 'INVALID' })
  })

  it('rejects duplicate or invalid categorization lines', () => {
    const command: CategorizationCommand = { ...base, kind: 'transaction.categorize', changes: [{ lineId: 'line-1', accountId: 'expense' }] }
    expect(validateCategorization(command)).toEqual({ ok: true })
    expect(validateCategorization({ ...command, changes: [...command.changes, command.changes[0]] })).toMatchObject({ ok: false })
    expect(validateCategorization({ ...command, changes: [{ lineId: '', accountId: 'expense' }] })).toMatchObject({ ok: false })
  })

  it('uses the existing fictional company journal validation', () => {
    const accounts = journalAccounts(DEMO_CLIENT_ID)
    const input = {
      date: '2026-08-03', description: 'Fictional draft', referenceNumber: '',
      lines: [
        { accountId: accounts[0].id, debitCents: 500, creditCents: 0, memo: '' },
        { accountId: accounts[1].id, debitCents: 0, creditCents: 500, memo: '' },
      ],
    }
    expect(validateJournalDraft(input, accounts, DEMO_CLIENT_ID)).toEqual({ ok: true })
    expect(validateJournalDraft({ ...input, lines: [input.lines[0], { ...input.lines[1], creditCents: 400 }] }, accounts, DEMO_CLIENT_ID)).toMatchObject({ ok: false })
    expect(validateJournalDraft({ ...input, lines: [{ ...input.lines[0], accountId: 'unknown' }, input.lines[1]] }, accounts, DEMO_CLIENT_ID)).toMatchObject({ ok: false })
  })

  it('reuses reconciliation checks, rejecting unbalanced or already completed records', () => {
    const seeded = buildDemoReconciliations()[0]
    expect(validateReconciliationCompletion(seeded, {})).toMatchObject({ ok: false })
    const draft = { ...seeded, status: 'draft' as const }
    expect(validateReconciliationCompletion(draft, {})).toEqual({ ok: true })
    expect(validateReconciliationCompletion({ ...draft, endingCents: draft.endingCents + 1 }, {})).toMatchObject({ ok: false })
  })

  it('requires current signoff evidence and an explanation when needed', () => {
    const inputs = demoMonthEndInputs({ year: 2026, month: 8 }, { records: [], signoffs: {} })
    const item = buildChecklist(inputs).items.find((row) => row.signoff?.allowed && row.signoff.noteRequired)
    expect(item?.signoff).toBeDefined()
    const command: MonthEndSignoffCommand = {
      ...base, kind: 'month-end.signoff', step: item!.id as SignoffStep,
      expectedEvidenceFingerprint: item!.signoff!.fingerprint, note: 'Fictional review',
    }
    expect(validateMonthEndSignoff(command, inputs)).toEqual({ ok: true })
    expect(validateMonthEndSignoff({ ...command, note: '' }, inputs)).toMatchObject({ ok: false, code: 'INVALID' })
    expect(validateMonthEndSignoff({ ...command, expectedEvidenceFingerprint: 'stale' }, inputs)).toMatchObject({ ok: false, code: 'CONFLICT' })
  })

  it('uses request restrictions and detects stale finding evidence', () => {
    const request: RequestStatusCommand = { ...base, kind: 'client-request.status', status: 'Waiting for Client' }
    expect(validateRequestStatus(request)).toEqual({ ok: true })
    expect(validateRequestStatus({ ...request, status: 'Completed' })).toMatchObject({ ok: false })
    const finding: FindingDecisionCommand = { ...base, kind: 'review.decide', decision: 'dismissed', expectedEvidenceFingerprint: 'evidence-1', reason: 'Reviewed fixture' }
    expect(validateFindingDecision(finding, 'evidence-1')).toEqual({ ok: true })
    expect(validateFindingDecision({ ...finding, reason: '' }, 'evidence-1')).toMatchObject({ ok: false, code: 'INVALID' })
    expect(validateFindingDecision(finding, 'evidence-2')).toMatchObject({ ok: false, code: 'CONFLICT' })
  })
})
