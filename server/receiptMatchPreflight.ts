import { getAdditionalDemoCompany } from '../shared/demoCompanyBooks.js'
import { isValidIsoDate } from '../shared/period.js'
import type { RequestDetails, RequestScope } from './clientRequestStore.js'
import type { DemoEntryStore } from './demoEntryStore.js'
import type { DemoPaymentStore } from './demoPaymentStore.js'
import { buildDemoTransactionRegistry, type RegistryTransaction } from './transactionRegistry.js'

type Candidate = {
  transaction: RegistryTransaction
  documentId: string
  vendor: string
}

export type ReceiptPreflightResult =
  | { ok: true; candidate: Candidate }
  | { ok: false; reason: string }

const vendorKey = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()

function cents(value: string | undefined): number | null {
  if (!value) return null
  const match = /^\$?((?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+))(?:\.([0-9]{2}))?$/.exec(value.trim())
  if (!match) return null
  const result = Number(match[1].replace(/,/g, '')) * 100 + Number(match[2] ?? '0')
  return Number.isSafeInteger(result) && result > 0 ? result : null
}

/**
 * Advisory snapshot check only. It must not be used to authorize a match or completion:
 * the registry and request data are not read under one shared write lock.
 */
export async function inspectReceiptCandidate(
  scope: RequestScope,
  requestId: string,
  documentId: string,
  transactionId: string,
  expectedVersion: number,
  details: RequestDetails | null,
  entries: DemoEntryStore,
  payments: DemoPaymentStore,
): Promise<ReceiptPreflightResult> {
  const reject = (reason: string): ReceiptPreflightResult => ({ ok: false, reason })
  if (scope.source !== 'demo') return reject('Only demo fixture candidates are supported.')
  const request = details?.request
  if (!request || request.id !== requestId || request.source !== scope.source || request.clientId !== scope.clientId
    || !Number.isSafeInteger(expectedVersion) || request.version !== expectedVersion) return reject('Request scope or version is invalid.')
  if (request.requestType !== 'Missing Receipt' && request.requestedDocumentType !== 'Receipt') return reject('The request is not for a receipt.')
  if (!['Sent', 'Waiting for Client', 'Client Responded', 'Needs Follow-Up'].includes(request.status)) return reject('The request status does not permit a candidate.')
  if (!transactionId || request.relatedTransactionId !== transactionId) return reject('The transaction is not the one requested.')
  const document = details.documents.find((item) => item.id === documentId)
  if (!document || document.requestId !== requestId || document.source !== scope.source || document.clientId !== scope.clientId
    || document.type !== 'Receipt' || !document.name.trim() || !document.vendor?.trim() || !document.date
    || !isValidIsoDate(document.date) || cents(document.amount) === null || document.reviewStatus === 'Rejected'
    || (document.relatedTransactionId !== undefined && document.relatedTransactionId !== transactionId)
    || document.matchStatus === 'Matched' || document.matchedTransactionId !== undefined) return reject('Receipt metadata is incomplete or inconsistent.')

  const company = getAdditionalDemoCompany(scope.clientId)
  const fixture = company?.transactions.find((item) => item.id === transactionId)
  if (!fixture || !(transactionId.startsWith(`${scope.clientId}-fuel-`) || transactionId.startsWith(`${scope.clientId}-card-supplies-`))) {
    return reject('This transaction source or fixture type is not supported.')
  }
  const registry = await buildDemoTransactionRegistry(entries, payments)
  const transaction = registry.all.find((item) => item.id === transactionId && item.clientId === scope.clientId)
  if ((registry.counts.get(transactionId) ?? 0) !== 1 || !transaction || transaction.sourceType !== 'demo-fixture'
    || transaction.lifecycle !== 'active') return reject('The transaction identity is unavailable or ambiguous.')
  if (cents(document.amount) !== fixture.amountCents || vendorKey(document.vendor) !== vendorKey(fixture.payee)) {
    return reject('Receipt amount or vendor does not agree with the fixture.')
  }
  return { ok: true, candidate: { transaction, documentId, vendor: fixture.payee } }
}
