import { randomUUID } from 'node:crypto'
import { DEMO_CLIENT_ID, demoCardRows, demoCheckingRows } from '../shared/demoBooks.js'
import { getAdditionalDemoCompany } from '../shared/demoCompanyBooks.js'
import { buildAdditionalDemoReconciliations, buildDemoReconciliations, demoMonthEndInputs } from '../shared/demoMonthEnd.js'
import { buildChecklist, STEP_ORDER, type StepId } from '../shared/monthEnd.js'
import { parsePeriodKey } from '../shared/period.js'
import { computeReconciliation, type CalcInput } from '../shared/reconciliation.js'
import type { DemoLedger } from '../shared/demoPayments.js'
import { createDraftJournalRecord, journalAccounts, validateJournalInput, type DemoJournalEntryInput, type DemoJournalRecord } from '../shared/demoJournalEntries.js'
import { isFirmRequestText, isFirmRequestVersion, isWritableFirmRequestStatus, type FirmRequestStatus } from '../shared/firmClientRequests.js'

type DemoRequest = { id: string; companyId: string; question: string; status: FirmRequestStatus; version: number }
type Transaction = { id: string; date: string; payee: string; amountCents: number; status: string; lines: { id: string; categoryId: string; amountCents: number }[] }
type TransactionState = { transaction: Transaction; version: number }
type DraftRecon = { input: CalcInput; version: number }
type FindingState = { status: 'Open' | 'Under review' | 'Dismissed'; version: number; fingerprint: string }

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
const isStep = (value: unknown): value is StepId => typeof value === 'string' && STEP_ORDER.some((step) => step === value) && value !== 'approval'

export function createWorkflows(deps: {
  company: (id: unknown) => { id: string; name: string; ledger: DemoLedger }
  invalid: () => Error
  conflict: (message: string) => Error
  noBooks: () => Error
}) {
  const { company, invalid, conflict, noBooks } = deps
  const transactions = new Map<string, Map<string, TransactionState>>()
  const journals = new Map<string, DemoJournalRecord[]>()
  const reconciliations = new Map<string, DraftRecon>()
  const progress = new Map<string, Set<StepId>>()
  const requests = new Map<string, DemoRequest[]>()
  const findings = new Map<string, FindingState>()
  const seedReconciliations = [...buildDemoReconciliations(), ...buildAdditionalDemoReconciliations()]
  const key = (...parts: string[]) => JSON.stringify(parts)
  const copy = <T>(value: T): T => structuredClone(value)

  function companyTransactionsState(id: string) {
    let rows = transactions.get(id)
    if (!rows) {
      const source: Transaction[] = id === DEMO_CLIENT_ID
        ? [
            ...demoCheckingRows.map(([rowId, date, payee, amount]) => ({ id: rowId, date, payee, amountCents: Math.round(amount * 100), status: 'Needs Review', lines: [{ id: `${rowId}-line-1`, categoryId: 'uncategorized', amountCents: Math.round(amount * 100) }] })),
            ...demoCardRows.filter((row) => row[6]).map(([rowId, date, payee, amount]) => ({ id: rowId, date, payee, amountCents: Math.round(amount * 100), status: 'Needs Review', lines: [{ id: `${rowId}-line-1`, categoryId: 'uncategorized', amountCents: Math.round(amount * 100) }] })),
          ]
        : getAdditionalDemoCompany(id)!.transactions.map((item) => ({
            id: item.id, date: item.date, payee: item.payee, amountCents: item.amountCents, status: item.status,
            lines: item.lines?.map((line) => ({ id: line.id, categoryId: line.categoryId, amountCents: line.amountCents }))
              ?? [{ id: `${item.id}-line-1`, categoryId: item.categoryId, amountCents: item.amountCents }],
          }))
      rows = new Map(source.map((transaction) => [transaction.id, { transaction: copy(transaction), version: 1 }]))
      transactions.set(id, rows)
    }
    return rows
  }
  function version(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value < 2147483647
  }
  function journalInput(value: unknown): DemoJournalEntryInput {
    if (!object(value) || !exact(value, ['date', 'description', 'referenceNumber', 'lines'])
      || typeof value.date !== 'string' || typeof value.description !== 'string' || typeof value.referenceNumber !== 'string'
      || !Array.isArray(value.lines) || value.lines.length < 2 || value.lines.length > 100) throw invalid()
    const lines = value.lines.map((line) => {
      if (!object(line) || !exact(line, ['accountId', 'debitCents', 'creditCents', 'memo'])
        || typeof line.accountId !== 'string' || typeof line.debitCents !== 'number'
        || typeof line.creditCents !== 'number' || typeof line.memo !== 'string') throw invalid()
      return { accountId: line.accountId, debitCents: line.debitCents, creditCents: line.creditCents, memo: line.memo }
    })
    if (!Number.isSafeInteger(lines.reduce((sum, line) => sum + line.debitCents, 0))
      || !Number.isSafeInteger(lines.reduce((sum, line) => sum + line.creditCents, 0))) throw invalid()
    return { date: value.date, description: value.description, referenceNumber: value.referenceNumber, lines }
  }
  function reconInput(id: string, accountId: unknown): CalcInput {
    if (typeof accountId !== 'string') throw invalid()
    const abcSource = accountId === 'chase-checking' ? {
      kind: 'bank' as const, beginningCents: 4700000, endingCents: 4842172,
      transactions: demoCheckingRows.map(([rowId, date, payee, amount, direction]) => ({ id: rowId, date, payee, memo: '', amountCents: Math.round(amount * 100), direction })),
    } : accountId === 'chase-card' ? {
      kind: 'credit_card' as const, beginningCents: 552420, endingCents: 623450,
      transactions: demoCardRows.filter((row) => row[6]).map(([rowId, date, payee, amount]) => ({ id: rowId, date, payee, memo: '', amountCents: Math.round(amount * 100), direction: 'increase' as const })),
    } : undefined
    const source = id === DEMO_CLIENT_ID
      ? abcSource && { ...abcSource, periodStart: '2026-08-01', periodEnd: '2026-08-31', statementDate: '2026-08-31', statementLines: [] }
      : getAdditionalDemoCompany(id)!.statements.find((item) => item.accountId === accountId && item.period.year === 2026 && item.period.month === 8)
    if (!source) throw conflict('No fictional statement exists for that company and account.')
    return {
      accountKind: id === DEMO_CLIENT_ID ? abcSource!.kind : getAdditionalDemoCompany(id)!.reconciliationAccounts.find((item) => item.id === accountId)!.kind,
      periodStart: source.periodStart, periodEnd: source.periodEnd, statementDate: source.statementDate,
      beginningCents: source.beginningCents, endingCents: source.endingCents,
      openingConfirmed: false, statementMode: 'manual', statementLines: copy(source.statementLines),
      transactions: copy(source.transactions), clearedIds: [], matches: [], completeness: { complete: true, reasons: [] },
    }
  }
  function reconResult(draft: DraftRecon) {
    return { ...copy(draft), calculation: computeReconciliation(draft.input), completionSupported: false, durable: false }
  }

  function dispatch(request: Record<string, unknown>): { handled: boolean; value?: unknown } {
    const op = request.operation
    switch (op) {
      case 'transactions.list': {
        if (!exact(request, ['operation', 'companyId'])) throw invalid()
        const c = company(request.companyId)
        return { handled: true, value: copy([...companyTransactionsState(c.id).values()]) }
      }
      case 'transaction.categorize': {
        if (!exact(request, ['operation', 'companyId', 'transactionId', 'lineId', 'category', 'expectedVersion'])
          || typeof request.transactionId !== 'string' || typeof request.lineId !== 'string'
          || typeof request.category !== 'string' || !version(request.expectedVersion)) throw invalid()
        const c = company(request.companyId), rows = companyTransactionsState(c.id), current = rows.get(request.transactionId)
        if (!current) throw conflict('Transaction is not available in this demo company.')
        if (current.version !== request.expectedVersion) throw conflict('Transaction changed; reload it.')
        const category = c.ledger.accounts.find((account) => account.id === request.category && ['expense', 'cogs', 'other_expense'].includes(account.klass) && account.id !== 'uncategorized')
        if (!category) throw invalid()
        const line = current.transaction.lines.find((item) => item.id === request.lineId)
        if (!line) throw conflict('Transaction line is not available.')
        if (line.categoryId === category.id) throw conflict('Category has not changed.')
        if (current.transaction.lines.reduce((sum, item) => sum + item.amountCents, 0) !== current.transaction.amountCents) throw conflict('Transaction line amounts do not match the total.')
        const lines = current.transaction.lines.map((item) => item.id === line.id ? { ...item, categoryId: category.id } : item)
        const updated = { ...current.transaction, lines, status: current.transaction.status === 'Needs Review' && lines.every((item) => item.categoryId !== 'uncategorized') ? 'Categorized' : current.transaction.status }
        const next = { transaction: updated, version: current.version + 1 }
        rows.set(request.transactionId, next)
        return { handled: true, value: { ...copy(next), affectsLedger: false, durable: false } }
      }
      case 'journals.list': {
        if (!exact(request, ['operation', 'companyId'])) throw invalid()
        const c = company(request.companyId)
        return { handled: true, value: copy(journals.get(c.id) ?? []) }
      }
      case 'journal.createDraft': {
        if (!exact(request, ['operation', 'companyId', 'input'])) throw invalid()
        const c = company(request.companyId), input = journalInput(request.input)
        const errors = validateJournalInput(input, journalAccounts(c.id), c.id)
        if (Object.keys(errors).length) throw conflict(Object.values(errors).join(' '))
        const record = createDraftJournalRecord(randomUUID(), c.id, input, 'Fictional demo', new Date().toISOString())
        journals.set(c.id, [...(journals.get(c.id) ?? []), record])
        return { handled: true, value: copy(record) }
      }
      case 'reconciliation.read': {
        if (!exact(request, ['operation', 'companyId', 'accountId']) || typeof request.accountId !== 'string') throw invalid()
        const c = company(request.companyId)
        const draft = reconciliations.get(key(c.id, request.accountId)) ?? { input: reconInput(c.id, request.accountId), version: 0 }
        return { handled: true, value: reconResult(draft) }
      }
      case 'reconciliation.saveDraft': {
        if (!exact(request, ['operation', 'companyId', 'accountId', 'clearedIds', 'expectedVersion'])
          || typeof request.accountId !== 'string' || !Array.isArray(request.clearedIds)
          || request.clearedIds.length > 5000 || request.clearedIds.some((id) => typeof id !== 'string')
          || new Set(request.clearedIds).size !== request.clearedIds.length
          || typeof request.expectedVersion !== 'number' || !Number.isSafeInteger(request.expectedVersion) || request.expectedVersion < 0) throw invalid()
        const c = company(request.companyId), k = key(c.id, request.accountId)
        const current = reconciliations.get(k) ?? { input: reconInput(c.id, request.accountId), version: 0 }
        if (current.version !== request.expectedVersion) throw conflict('Reconciliation changed; reload it.')
        if (request.clearedIds.some((id) => !current.input.transactions.some((txn) => txn.id === id))) throw invalid()
        const clearedIds = request.clearedIds.filter((id): id is string => typeof id === 'string')
        const next = { input: { ...current.input, clearedIds }, version: current.version + 1 }
        reconciliations.set(k, next)
        return { handled: true, value: reconResult(next) }
      }
      case 'monthEnd.read':
      case 'monthEnd.mark': {
        if (!exact(request, op === 'monthEnd.read' ? ['operation', 'companyId', 'period'] : ['operation', 'companyId', 'period', 'step', 'marked'])
          || typeof request.period !== 'string') throw invalid()
        const c = company(request.companyId), period = parsePeriodKey(request.period)
        if (!period || !c.ledger || !(c.id === DEMO_CLIENT_ID ? period.year === 2026 && period.month >= 5 && period.month <= 8 : getAdditionalDemoCompany(c.id)!.periods.some((p) => p.year === period.year && p.month === period.month))) throw noBooks()
        const k = key(c.id, request.period)
        const marked = progress.get(k) ?? new Set<StepId>()
        if (op === 'monthEnd.mark') {
          if (!isStep(request.step) || typeof request.marked !== 'boolean') throw invalid()
          if (request.marked) marked.add(request.step); else marked.delete(request.step)
          progress.set(k, marked)
        }
        const records = seedReconciliations.filter((record) => record.clientId === c.id)
        const additional = getAdditionalDemoCompany(c.id)
        const ledger = additional ? { ...c.ledger, reconAccounts: additional.reconciliationAccounts } : c.ledger
        const checklist = buildChecklist(demoMonthEndInputs(period, { records, signoffs: {}, ledger, clientId: c.id }))
        return { handled: true, value: { checklist, marked: [...marked], marksAreNotSignoffs: true, durable: false } }
      }
      case 'requests.list': {
        if (!exact(request, ['operation', 'companyId'])) throw invalid()
        const c = company(request.companyId)
        return { handled: true, value: copy(requests.get(c.id) ?? []) }
      }
      case 'request.create': {
        if (!exact(request, ['operation', 'companyId', 'question']) || !isFirmRequestText(request.question, 4000)) throw invalid()
        const c = company(request.companyId)
        const record: DemoRequest = { id: randomUUID(), companyId: c.id, question: request.question.trim(), status: 'Draft', version: 1 }
        requests.set(c.id, [...(requests.get(c.id) ?? []), record])
        return { handled: true, value: copy(record) }
      }
      case 'request.setStatus': {
        if (!exact(request, ['operation', 'companyId', 'requestId', 'status', 'expectedVersion'])
          || typeof request.requestId !== 'string' || !isWritableFirmRequestStatus(request.status) || !isFirmRequestVersion(request.expectedVersion)) throw invalid()
        const c = company(request.companyId), rows = requests.get(c.id) ?? [], current = rows.find((row) => row.id === request.requestId)
        if (!current || current.version !== request.expectedVersion) throw conflict('Request is unavailable or changed.')
        const next = { ...current, status: request.status, version: current.version + 1 }
        requests.set(c.id, rows.map((row) => row.id === next.id ? next : row))
        return { handled: true, value: copy(next) }
      }
      case 'findings.list': {
        if (!exact(request, ['operation', 'companyId'])) throw invalid()
        const c = company(request.companyId)
        const result = [...companyTransactionsState(c.id).values()].filter((row) => ['Needs Review', 'Needs Receipt'].includes(row.transaction.status)).map(({ transaction, version: sourceVersion }) => {
          const state = findings.get(key(c.id, transaction.id))
          return { transactionId: transaction.id, sourceVersion, status: state?.fingerprint === String(sourceVersion) ? state.status : 'Open', version: state?.version ?? 0 }
        })
        return { handled: true, value: result }
      }
      case 'finding.setStatus': {
        if (!exact(request, ['operation', 'companyId', 'transactionId', 'status', 'expectedVersion', 'sourceVersion'])
          || typeof request.transactionId !== 'string' || !['Open', 'Under review', 'Dismissed'].some((status) => status === request.status)
          || typeof request.expectedVersion !== 'number' || !Number.isSafeInteger(request.expectedVersion) || request.expectedVersion < 0
          || !version(request.sourceVersion)) throw invalid()
        const c = company(request.companyId), row = companyTransactionsState(c.id).get(request.transactionId)
        if (!row || !['Needs Review', 'Needs Receipt'].includes(row.transaction.status) || row.version !== request.sourceVersion) throw conflict('Finding evidence changed or is unavailable.')
        const k = key(c.id, request.transactionId), prior = findings.get(k)
        if ((prior?.version ?? 0) !== request.expectedVersion) throw conflict('Finding changed; reload it.')
        const status = request.status
        if (status !== 'Open' && status !== 'Under review' && status !== 'Dismissed') throw invalid()
        const next: FindingState = { status, version: (prior?.version ?? 0) + 1, fingerprint: String(row.version) }
        findings.set(k, next)
        return { handled: true, value: copy(next) }
      }
      default:
        return { handled: false }
    }
  }
  return { dispatch }
}
