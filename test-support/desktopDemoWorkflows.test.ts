import { describe, expect, it } from 'vitest'
import { createDesktopDemoService } from '../desktop-demo/service.js'
import { DEMO_CLIENT_ID } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS } from '../shared/demoCompanyBooks.js'
import { computeReconciliation, type CalcInput } from '../shared/reconciliation.js'
import { journalAccounts } from '../shared/demoJournalEntries.js'

const companyId = DEMO_CLIENT_ID
const other = ADDITIONAL_DEMO_CLIENT_IDS[0]
type Row = { transaction: { id: string; status: string; lines: { id: string; categoryId: string; amountCents: number }[] }; version: number }
type Recon = { input: CalcInput; version: number; calculation: ReturnType<typeof computeReconciliation>; completionSupported: boolean }
type Request = { id: string; companyId: string; version: number; status: string }

describe('desktop demo workflows', () => {
  it('scopes transaction annotations, validates categories and rejects stale versions', () => {
    const app = createDesktopDemoService()
    const rows = app.dispatch({ operation: 'transactions.list', companyId }) as Row[]
    const row = rows[1], line = row.transaction.lines[0]
    const payload = { operation: 'transaction.categorize', companyId, transactionId: row.transaction.id, lineId: line.id, category: 'materials', expectedVersion: row.version }
    const before = app.dispatch({ operation: 'report.read', companyId, period: '2026-08', report: 'profit-loss' })
    expect(app.dispatch(payload)).toMatchObject({ version: 2, affectsLedger: false, transaction: { lines: [{ categoryId: 'materials' }] } })
    expect(() => app.dispatch(payload)).toThrow(/changed/)
    expect(() => app.dispatch({ ...payload, companyId: other })).toThrow()
    expect(() => app.dispatch({ ...payload, transactionId: rows[2].transaction.id, lineId: rows[2].transaction.lines[0].id, category: 'checking' })).toThrow()
    expect(app.dispatch({ operation: 'report.read', companyId, period: '2026-08', report: 'profit-loss' })).toEqual(before)
    expect((createDesktopDemoService().dispatch({ operation: 'transactions.list', companyId }) as Row[])[1]).toEqual(row)
  })

  it('creates validated balanced journal drafts without posting and isolates company records', () => {
    const app = createDesktopDemoService()
    const [a, b] = journalAccounts(companyId)
    const input = {
      date: '2026-08-15', description: 'Fictional correction', referenceNumber: 'DEMO',
      lines: [{ accountId: a.id, debitCents: 500, creditCents: 0, memo: '' }, { accountId: b.id, debitCents: 0, creditCents: 500, memo: '' }],
    }
    expect(app.dispatch({ operation: 'journal.createDraft', companyId, input })).toMatchObject({ status: 'Draft', clientId: companyId, version: 1 })
    expect(app.dispatch({ operation: 'journals.list', companyId: other })).toEqual([])
    expect(() => app.dispatch({ operation: 'journal.createDraft', companyId, input: { ...input, lines: [input.lines[0], { ...input.lines[1], creditCents: 400 }] } })).toThrow(/equal/)
    expect(() => app.dispatch({ operation: 'journal.post', companyId })).toThrow(/not available/)
    expect(createDesktopDemoService().dispatch({ operation: 'journals.list', companyId })).toEqual([])
  })

  it('calculates reconciliation from company-owned fixtures and validates cleared IDs and versions', () => {
    const app = createDesktopDemoService()
    const read = { operation: 'reconciliation.read', companyId, accountId: 'chase-checking' }
    const draft = app.dispatch(read) as Recon
    expect(draft.calculation).toEqual(computeReconciliation(draft.input))
    expect(draft.completionSupported).toBe(false)
    const id = draft.input.transactions[0].id
    const save = { operation: 'reconciliation.saveDraft', companyId, accountId: 'chase-checking', clearedIds: [id], expectedVersion: 0 }
    const next = app.dispatch(save) as Recon
    expect(next.version).toBe(1)
    expect(next.calculation).toEqual(computeReconciliation(next.input))
    expect(() => app.dispatch(save)).toThrow(/changed/)
    expect(() => app.dispatch({ ...save, expectedVersion: 1, clearedIds: ['another-company-id'] })).toThrow()
    expect(() => app.dispatch({ ...read, companyId: other })).toThrow()
    expect((createDesktopDemoService().dispatch(read) as Recon).version).toBe(0)
  })

  it('marks progress separately from the calculated checklist and cannot close a period', () => {
    const app = createDesktopDemoService()
    const read = { operation: 'monthEnd.read', companyId, period: '2026-08' }
    const before = app.dispatch(read)
    const after = app.dispatch({ operation: 'monthEnd.mark', companyId, period: '2026-08', step: 'duplicates', marked: true })
    expect(after).toMatchObject({ marked: ['duplicates'], marksAreNotSignoffs: true })
    expect(after).toMatchObject({ checklist: (before as { checklist: unknown }).checklist })
    expect(app.dispatch({ ...read, companyId: other })).toMatchObject({ marked: [] })
    expect(() => app.dispatch({ operation: 'monthEnd.mark', companyId, period: '2026-08', step: 'approval', marked: true })).toThrow()
    expect(() => app.dispatch({ operation: 'monthEnd.close', companyId, period: '2026-08' })).toThrow()
    expect(createDesktopDemoService().dispatch(read)).toMatchObject({ marked: [] })
  })

  it('creates versioned requests only in the selected company and rejects invalid completion', () => {
    const app = createDesktopDemoService()
    const created = app.dispatch({ operation: 'request.create', companyId, question: 'Fictional missing receipt?' }) as Request
    expect(created).toMatchObject({ companyId, status: 'Draft', version: 1 })
    const change = { operation: 'request.setStatus', companyId, requestId: created.id, status: 'Waiting for Client', expectedVersion: 1 }
    expect(app.dispatch(change)).toMatchObject({ version: 2, status: 'Waiting for Client' })
    expect(() => app.dispatch(change)).toThrow(/changed/)
    expect(() => app.dispatch({ ...change, companyId: other })).toThrow()
    expect(() => app.dispatch({ ...change, status: 'Completed', expectedVersion: 2 })).toThrow()
    expect(() => app.dispatch({ operation: 'request.create', companyId: 'quickbooks-sandbox', question: 'Test' })).toThrow()
    expect(app.dispatch({ operation: 'requests.list', companyId: other })).toEqual([])
    expect(createDesktopDemoService().dispatch({ operation: 'requests.list', companyId })).toEqual([])
  })

  it('versions findings and rejects decisions after source edits', () => {
    const app = createDesktopDemoService()
    const finding = (app.dispatch({ operation: 'findings.list', companyId }) as { transactionId: string; sourceVersion: number; version: number }[])[1]
    const set = { operation: 'finding.setStatus', companyId, transactionId: finding.transactionId, status: 'Dismissed', expectedVersion: finding.version, sourceVersion: finding.sourceVersion }
    expect(app.dispatch(set)).toMatchObject({ status: 'Dismissed', version: 1 })
    expect(() => app.dispatch(set)).toThrow(/changed/)
    const row = (app.dispatch({ operation: 'transactions.list', companyId }) as Row[]).find((item) => item.transaction.id === finding.transactionId)!
    app.dispatch({ operation: 'transaction.categorize', companyId, transactionId: finding.transactionId, lineId: row.transaction.lines[0].id, category: 'materials', expectedVersion: row.version })
    expect(() => app.dispatch({ ...set, expectedVersion: 1 })).toThrow(/evidence changed/)
    expect(() => app.dispatch({ ...set, companyId: other })).toThrow()
  })

  it('rejects non-demo companies and unsupported extra fields across every workflow', () => {
    const app = createDesktopDemoService()
    const operations = ['transactions.list', 'journals.list', 'requests.list', 'findings.list']
    for (const operation of operations) {
      expect(() => app.dispatch({ operation, companyId: 'quickbooks-sandbox' })).toThrow(/fictional/)
      expect(() => app.dispatch({ operation, companyId, path: 'untrusted' })).toThrow()
    }
    expect(() => app.dispatch({ operation: 'reconciliation.read', companyId: 'quickbooks-sandbox', accountId: 'chase-checking' })).toThrow()
    expect(() => app.dispatch({ operation: 'monthEnd.read', companyId: 'quickbooks-sandbox', period: '2026-08' })).toThrow()
    expect(() => app.dispatch({ operation: 'request.create', companyId, question: '  ' })).toThrow()
    expect(() => app.dispatch({ operation: 'reconciliation.saveDraft', companyId, accountId: 'chase-checking', clearedIds: ['a', 'a'], expectedVersion: 0 })).toThrow()
  })

  it('uses the selected company accounts for month-end reconciliation facts', () => {
    const app = createDesktopDemoService()
    const result = app.dispatch({ operation: 'monthEnd.read', companyId: other, period: '2026-08' }) as {
      checklist: { items: { id: string; details: string[] }[] }
    }
    const details = result.checklist.items.find((item) => item.id === 'reconcile-bank')!.details.join(' ')
    expect(details).not.toContain('Chase Business Checking')
    expect(details.length).toBeGreaterThan(0)
  })
})
