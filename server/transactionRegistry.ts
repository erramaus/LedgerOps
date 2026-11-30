import express from 'express'
import { DEMO_CLIENT_ID } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS, getAdditionalDemoCompany } from '../shared/demoCompanyBooks.js'
import { activeRevision, ENTRY_TYPE_LABELS } from '../shared/demoEntries.js'
import { paymentDocument } from '../shared/demoPayments.js'
import { isValidIsoDate } from '../shared/period.js'
import type { DemoEntryStore } from './demoEntryStore.js'
import type { DemoPaymentStore } from './demoPaymentStore.js'

export type RegistrySource = 'demo-fixture' | 'demo-manual-entry' | 'demo-payment'
export type RegistryTransaction = {
  id: string
  clientId: string
  sourceType: RegistrySource
  date: string
  amountCents: number
  description: string
  verificationStatus: 'verified-server-snapshot'
  lifecycle: 'active' | 'reversed-original' | 'reversal'
}

const clientIds = [DEMO_CLIENT_ID, ...ADDITIONAL_DEMO_CLIENT_IDS]
const limitations = [
  { sourceType: 'abc-browser-fixture', reason: 'ABC transaction fixtures and browser edits are not server-authoritative.' },
  { sourceType: 'browser-edits', reason: 'Browser-only changes are not included.' },
  { sourceType: 'manual-entry-history', reason: 'Superseded and reversed manual-entry revisions are not included.' },
  { sourceType: 'quickbooks', reason: 'QuickBooks registry lookup is not supported; use the existing authenticated QuickBooks integration.' },
]

export async function buildDemoTransactionRegistry(entries: DemoEntryStore, payments: DemoPaymentStore) {
  const rows = await Promise.all(clientIds.map(async (clientId) => {
    const [entryRecords, books] = await Promise.all([entries.list(clientId), payments.list(clientId)])
    if (entryRecords.some((record) => record.clientId !== clientId) || books.some((book) => book.clientId !== clientId)) {
      throw new Error('Transaction registry received records outside the requested client scope.')
    }
    const company = getAdditionalDemoCompany(clientId)
    const fixtures: RegistryTransaction[] = (company?.transactions ?? []).map((item) => ({
      id: item.id, clientId, sourceType: 'demo-fixture', date: item.date, amountCents: item.amountCents,
      description: item.description, verificationStatus: 'verified-server-snapshot', lifecycle: 'active',
    }))
    const manual: RegistryTransaction[] = entryRecords.flatMap((record) => {
      const revision = activeRevision(record)
      return revision ? [{
        id: revision.entryId, clientId, sourceType: 'demo-manual-entry' as const, date: revision.date, amountCents: revision.amountCents,
        description: `${ENTRY_TYPE_LABELS[revision.type]} entered manually${revision.memo.trim() ? ` - ${revision.memo.trim()}` : ''}`,
        verificationStatus: 'verified-server-snapshot' as const, lifecycle: 'active' as const,
      }] : []
    })
    const paymentRows: RegistryTransaction[] = books.flatMap((book) => {
      const document = paymentDocument(book.kind, book.documentId, clientId)
      if (!document) throw new Error('Transaction registry cannot verify a payment document.')
      return book.payments.flatMap((payment): RegistryTransaction[] => {
        const base: RegistryTransaction = {
          id: payment.id, clientId, sourceType: 'demo-payment', date: payment.date, amountCents: payment.amountCents,
          description: `${book.kind === 'invoice' ? 'Invoice' : 'Bill'} ${document.number}`,
          verificationStatus: 'verified-server-snapshot', lifecycle: payment.status === 'reversed' ? 'reversed-original' : 'active',
        }
        return payment.status === 'reversed'
          ? [base, { ...base, id: `${payment.id}-reversal`, description: `Reversal of ${base.description}`, lifecycle: 'reversal' }]
          : [base]
      })
    })
    return [...fixtures, ...manual, ...paymentRows]
  }))
  const all = rows.flat()
  if (all.some((item) => !item.id || !item.description || !isValidIsoDate(item.date)
    || !Number.isSafeInteger(item.amountCents) || item.amountCents < 0)) {
    throw new Error('Transaction registry contains invalid source data.')
  }
  const counts = new Map<string, number>()
  for (const item of all) counts.set(item.id, (counts.get(item.id) ?? 0) + 1)
  return { all, counts }
}

export function createDemoTransactionRegistryRouter(entries: DemoEntryStore, payments: DemoPaymentStore) {
  const router = express.Router()
  router.get(['/:clientId', '/:clientId/:transactionId'], async (request, response) => {
    const clientId = request.params.clientId
    const id = request.params.transactionId
    if (typeof clientId !== 'string' || !clientIds.includes(clientId)
      || (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 200))
      || Object.keys(request.query).length > 0) {
      return void response.status(400).json({ error: 'Invalid demo client, transaction ID, or unsupported query.' })
    }
    try {
      const { all, counts } = await buildDemoTransactionRegistry(entries, payments)
      const owned = all.filter((item) => item.clientId === clientId)
      const conflicts = [...new Set(owned.filter((item) => (counts.get(item.id) ?? 0) > 1).map((item) => item.id))]
      const transactions = owned.filter((item) => !conflicts.includes(item.id))
      if (id !== undefined) {
        if (conflicts.includes(id)) return void response.status(409).json({ error: 'Transaction identity is ambiguous and cannot be verified.' })
        const transaction = transactions.find((item) => item.id === id)
        if (!transaction) return void response.status(404).json({ error: 'Transaction not found in the verified registry.', limitations })
        return void response.json({ transaction, limitations })
      }
      response.json({ transactions, conflicts, limitations })
    } catch (error) {
      console.error('[transaction registry] lookup failed:', error instanceof Error ? error.message : error)
      response.status(500).json({ error: 'Transaction registry could not be verified.' })
    }
  })
  return router
}
