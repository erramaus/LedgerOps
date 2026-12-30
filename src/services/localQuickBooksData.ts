import { isValidIsoDate, parseMoneyToCents } from '../../shared/reconciliation'
import type { ReportId } from '../../shared/accounting'
import { parseQbReport, type QbReportJson } from '../../shared/qbReports'
import { apiFetch } from './apiClient'

export const localEntities = ['Account', 'Purchase', 'Deposit', 'Payment', 'Transfer', 'CreditCardPayment', 'BillPayment', 'SalesReceipt', 'RefundReceipt', 'JournalEntry', 'Invoice', 'Bill'] as const
export type LocalEntity = typeof localEntities[number]
export type CategoryStatus = 'missing' | 'categorized' | 'unavailable'
export type LocalRecord = {
  id: string; name: string; date: string; documentNumber: string; amount: number | null; accountType: string
  counterparty: string; dueDate: string; balance: number | null; description: string; currency: string
  currentBalance: number | null; active: boolean | null; accountIds: string[]
  categoryStatus: CategoryStatus
  lines: { description: string; amount: number | null; category: string; categoryStatus: CategoryStatus }[]
}
export type RecordPage = { items: LocalRecord[]; hasMore: boolean }
export type RecordList = { items: LocalRecord[]; complete: boolean }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const amount = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value))
const categoryStatus = (value: unknown): value is CategoryStatus => value === 'missing' || value === 'categorized' || value === 'unavailable'

export async function localQuickBooksGet(path: string, signal?: AbortSignal): Promise<unknown> {
  const response = await apiFetch(path, { signal })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new Error(object(body) && typeof body.error === 'string' ? body.error : 'QuickBooks Sandbox is unavailable.')
  return body
}

function isPage(value: unknown): value is RecordPage {
  return object(value) && typeof value.hasMore === 'boolean' && Array.isArray(value.items) && value.items.every((item: unknown) =>
    object(item) && typeof item.id === 'string' && item.id.length > 0 && typeof item.name === 'string'
    && typeof item.date === 'string' && typeof item.documentNumber === 'string' && typeof item.accountType === 'string'
    && typeof item.counterparty === 'string' && typeof item.dueDate === 'string' && typeof item.description === 'string'
    && typeof item.currency === 'string' && amount(item.amount) && amount(item.balance) && amount(item.currentBalance)
    && (item.active === null || typeof item.active === 'boolean') && categoryStatus(item.categoryStatus)
    && Array.isArray(item.accountIds) && item.accountIds.every((id: unknown) => typeof id === 'string')
    && Array.isArray(item.lines) && item.lines.every((line: unknown) => object(line) && typeof line.description === 'string'
      && amount(line.amount) && typeof line.category === 'string' && categoryStatus(line.categoryStatus)))
}

export async function loadLocalPage(clientId: string, entity: LocalEntity, start: number, signal?: AbortSignal): Promise<RecordPage> {
  const result = await localQuickBooksGet(`/api/local-quickbooks/${encodeURIComponent(clientId)}/records?entity=${encodeURIComponent(entity)}&start=${start}`, signal)
  if (!isPage(result) || (result.hasMore && result.items.length !== 100) || result.items.length > 100) throw new Error('QuickBooks Sandbox returned invalid records.')
  return result
}

/** Counts and unique IDs detect many changes, but these requests are not an atomic snapshot. */
export async function loadLocalList(clientId: string, entity: LocalEntity, signal?: AbortSignal): Promise<RecordList> {
  const count = async () => {
    const result = await localQuickBooksGet(`/api/local-quickbooks/${encodeURIComponent(clientId)}/count?entity=${encodeURIComponent(entity)}`, signal)
    if (!object(result) || typeof result.count !== 'number' || !Number.isSafeInteger(result.count) || result.count < 0 || result.count > 50000) {
      throw new Error('The record count is unavailable or exceeds 50,000; a complete paginated list cannot be verified.')
    }
    return result.count
  }
  const expected = await count()
  const items: LocalRecord[] = []
  const ids = new Set<string>()
  while (items.length < expected) {
    if (signal?.aborted) throw new DOMException('Record loading was cancelled.', 'AbortError')
    const result = await loadLocalPage(clientId, entity, items.length + 1, signal)
    if (result.items.length !== Math.min(100, expected - items.length)) {
      throw new Error(`The ${entity} pages are incomplete or inconsistent; records changed while loading. Retry before using totals.`)
    }
    for (const item of result.items) {
      if (ids.has(item.id)) throw new Error(`The ${entity} pages are incomplete or inconsistent; records changed while loading. Retry before using totals.`)
      ids.add(item.id)
      items.push(item)
    }
  }
  if (signal?.aborted) throw new DOMException('Record loading was cancelled.', 'AbortError')
  if (await count() !== expected) throw new Error(`The ${entity} pages are incomplete or inconsistent; records changed while loading. Retry before using totals.`)
  return { items, complete: true }
}

export const centsOf = (value: number | null): number | null => value === null ? null : parseMoneyToCents(String(value))
export function localMoney(value: number | null, currency: string): string {
  const cents = centsOf(value)
  if (cents === null) return 'Unavailable'
  const number = (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${currency && /^[A-Z]{3}$/.test(currency) ? currency : 'Currency unavailable'} ${number}`
}

export function documentStatus(item: Pick<LocalRecord, 'balance' | 'amount' | 'dueDate'>, today: string): string {
  const balance = centsOf(item.balance)
  const total = centsOf(item.amount)
  if (balance === null) return 'Unavailable'
  if (balance < 0) return 'Credit balance'
  if (balance === 0) return 'Settled balance'
  const settlement = total !== null && total > balance ? 'Partly settled' : 'Outstanding'
  if (!isValidIsoDate(today) || !isValidIsoDate(item.dueDate)) return `${settlement}; due date unavailable`
  return `${settlement}${item.dueDate < today ? '; overdue' : ''}`
}

export function outstandingTotal(list: RecordList): { cents: number; currency: string } | null {
  if (!list.complete) return null
  let total = 0
  const currencies = new Set<string>()
  for (const item of list.items) {
    const balance = centsOf(item.balance)
    if (balance === null || balance < 0) return null
    if (balance === 0) continue
    if (!/^[A-Z]{3}$/.test(item.currency)) return null
    currencies.add(item.currency)
    total += balance
    if (!Number.isSafeInteger(total)) return null
  }
  if (currencies.size !== 1) return null
  return { cents: total, currency: [...currencies][0] }
}

export function overdueItems(list: RecordList, today: string): LocalRecord[] {
  return list.items.filter((item) => {
    const balance = centsOf(item.balance)
    return balance !== null && balance > 0 && isValidIsoDate(item.dueDate) && isValidIsoDate(today) && item.dueDate < today
  })
}

export function unusualRecords(items: LocalRecord[]): Set<string> {
  const found = new Set<string>()
  const groups = new Map<string, { id: string; value: number }[]>()
  for (const item of items) {
    const value = centsOf(item.amount)
    if (value === null || value === 0 || !/^[A-Z]{3}$/.test(item.currency)) continue
    const group = groups.get(item.currency) ?? []
    group.push({ id: item.id, value: Math.abs(value) })
    groups.set(item.currency, group)
  }
  for (const group of groups.values()) {
    if (group.length < 6) continue
    group.sort((a, b) => a.value - b.value)
    const length = group.length - 1
    for (let index = 0; index < group.length; index++) {
      const at = (position: number) => group[position < index ? position : position + 1].value
      const middle = Math.floor(length / 2)
      const median = length % 2 ? at(middle) : (at(middle - 1) + at(middle)) / 2
      if (median > 0 && group[index].value >= median * 3) found.add(group[index].id)
    }
  }
  return found
}

export function purchaseReview(items: LocalRecord[]) {
  const unusual = unusualRecords(items)
  const groups = new Map<string, string[]>()
  for (const item of items) {
    const value = centsOf(item.amount)
    if (!isValidIsoDate(item.date) || value === null || !/^[A-Z]{3}$/.test(item.currency) || !item.counterparty.trim()) continue
    const key = JSON.stringify([item.date, value, item.currency, item.counterparty.trim().toLowerCase()])
    const group = groups.get(key) ?? []
    group.push(item.id)
    groups.set(key, group)
  }
  const duplicates = new Set([...groups.values()].filter((group) => group.length > 1).flat())
  return items.map((item) => {
    const evidence: string[] = []
    if (item.categoryStatus === 'missing') evidence.push('Possible missing or uncategorized account')
    if (unusual.has(item.id)) evidence.push('Amount is at least three times the median of five other same-currency purchases')
    if (duplicates.has(item.id)) evidence.push('Same date, amount, currency and counterparty as another purchase; compare')
    if (!isValidIsoDate(item.date)) evidence.push('Transaction date unavailable')
    if (centsOf(item.amount) === null) evidence.push('Amount unavailable')
    if (!item.counterparty.trim()) evidence.push('Counterparty unavailable')
    return { item, evidence }
  })
}

export function parseLocalReport(id: ReportId, title: string, value: QbReportJson, start: string, end: string) {
  const asOf = id === 'balance-sheet' || id === 'trial-balance' || id === 'ar-aging' || id === 'ap-aging'
  const table = parseQbReport(id, title, value, asOf ? { end } : { start, end })
  if (!table.meta?.end || (!asOf && !table.meta.start)) {
    table.checks = table.checks.map((check) => check.id === 'period'
      ? { ...check, status: 'unavailable', detail: 'QuickBooks did not provide all dates needed to verify the report period.' } : check)
  }
  return table
}
