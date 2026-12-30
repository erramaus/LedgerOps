import { DEMO_CLIENT_ID, DEMO_CLIENT_NAME, DEMO_PERIODS, demoLedger } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS, getAdditionalDemoCompany } from '../shared/demoCompanyBooks.js'
import { demoReport, hasDemoBooks } from '../shared/demoMonthEnd.js'
import type { ReportId } from '../shared/accounting.js'
import { parsePeriodKey, periodEnd, periodStart } from '../shared/period.js'
import type { DemoJournalEntryInput } from '../shared/demoJournalEntries.js'
import type { StepId } from '../shared/monthEnd.js'
import type { FirmRequestStatus } from '../shared/firmClientRequests.js'
import { createWorkflows } from './workflows.js'

export type DesktopDemoRequest =
  | { operation: 'companies.list' }
  | { operation: 'company.read'; companyId: string }
  | { operation: 'report.read'; companyId: string; period: string; report: ReportId }
  | { operation: 'visit.set'; companyId: string; visited: boolean }
  | { operation: 'transactions.list' | 'journals.list' | 'requests.list' | 'findings.list'; companyId: string }
  | { operation: 'transaction.categorize'; companyId: string; transactionId: string; lineId: string; category: string; expectedVersion: number }
  | { operation: 'journal.createDraft'; companyId: string; input: Pick<DemoJournalEntryInput, 'date' | 'description' | 'referenceNumber' | 'lines'> }
  | { operation: 'reconciliation.read'; companyId: string; accountId: string }
  | { operation: 'reconciliation.saveDraft'; companyId: string; accountId: string; clearedIds: string[]; expectedVersion: number }
  | { operation: 'monthEnd.read'; companyId: string; period: string }
  | { operation: 'monthEnd.mark'; companyId: string; period: string; step: StepId; marked: boolean }
  | { operation: 'request.create'; companyId: string; question: string }
  | { operation: 'request.setStatus'; companyId: string; requestId: string; status: Exclude<FirmRequestStatus, 'Completed'>; expectedVersion: number }
  | { operation: 'finding.setStatus'; companyId: string; transactionId: string; status: 'Open' | 'Under review' | 'Dismissed'; expectedVersion: number; sourceVersion: number }

export class DesktopDemoError extends Error {
  constructor(readonly code: 'INVALID_REQUEST' | 'UNSUPPORTED_OPERATION' | 'UNKNOWN_COMPANY' | 'NO_DEMO_BOOKS' | 'CONFLICT', message: string) {
    super(message)
    this.name = 'DesktopDemoError'
  }
}

const reports: readonly ReportId[] = ['profit-loss', 'balance-sheet', 'cash-flow', 'trial-balance', 'general-ledger', 'ar-aging', 'ap-aging']
const isReport = (value: unknown): value is ReportId => typeof value === 'string' && reports.some((report) => report === value)
const invalid = () => new DesktopDemoError('INVALID_REQUEST', 'Invalid desktop demo request.')
const unknownCompany = () => new DesktopDemoError('UNKNOWN_COMPANY', 'This fictional demo company does not exist.')

function company(companyId: unknown) {
  if (typeof companyId !== 'string') throw invalid()
  if (companyId === DEMO_CLIENT_ID) {
    return { id: DEMO_CLIENT_ID, name: DEMO_CLIENT_NAME, periods: DEMO_PERIODS, ledger: demoLedger }
  }
  const found = ADDITIONAL_DEMO_CLIENT_IDS.includes(companyId) ? getAdditionalDemoCompany(companyId) : undefined
  if (!found) throw unknownCompany()
  return { id: found.clientId, name: found.clientName, periods: found.periods, ledger: found.ledger }
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

/**
 * In-process capability interface only: no HTTP listener, environment, filesystem,
 * database driver, network gateway, or credentials.
 */
export function createDesktopDemoService() {
  const visited = new Map<string, boolean>()
  const workflows = createWorkflows({
    company, invalid,
    conflict: (message) => new DesktopDemoError('CONFLICT', message),
    noBooks: () => new DesktopDemoError('NO_DEMO_BOOKS', 'No fictional demo books exist for that period.'),
  })

  function dispatch(input: unknown): unknown {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalid()
    const request = input as Record<string, unknown>
    switch (request.operation) {
      case 'companies.list': {
        if (!exactKeys(request, ['operation'])) throw invalid()
        return [DEMO_CLIENT_ID, ...ADDITIONAL_DEMO_CLIENT_IDS].map((id) => {
          const item = company(id)
          return { id: item.id, name: item.name, visited: visited.get(id) === true }
        })
      }
      case 'company.read': {
        if (!exactKeys(request, ['operation', 'companyId'])) throw invalid()
        const item = company(request.companyId)
        return structuredClone({ id: item.id, name: item.name, periods: item.periods, ledger: item.ledger, visited: visited.get(item.id) === true })
      }
      case 'report.read': {
        if (!exactKeys(request, ['operation', 'companyId', 'period', 'report'])
          || typeof request.period !== 'string' || !isReport(request.report)) throw invalid()
        const item = company(request.companyId)
        const period = parsePeriodKey(request.period)
        if (!period || !hasDemoBooks(period, item.id)) throw new DesktopDemoError('NO_DEMO_BOOKS', 'No fictional demo books exist for that period.')
        return structuredClone(demoReport(request.report, {
          start: periodStart(period), end: periodEnd(period), label: request.period,
        }, item.ledger))
      }
      case 'visit.set': {
        if (!exactKeys(request, ['operation', 'companyId', 'visited']) || typeof request.visited !== 'boolean') throw invalid()
        const item = company(request.companyId)
        visited.set(item.id, request.visited)
        return { companyId: item.id, visited: request.visited, durable: false }
      }
      default:
        {
          const result = workflows.dispatch(request)
          if (result.handled) return result.value
        }
        throw new DesktopDemoError('UNSUPPORTED_OPERATION', 'This desktop demo operation is not available.')
    }
  }

  return { dispatch }
}
