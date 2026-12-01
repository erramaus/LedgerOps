import { createHash } from 'node:crypto'
import { OTHER_DEMO_COMPANIES } from '../shared/demoCompanyBooks.js'
import { isValidIsoDate } from '../shared/period.js'

export type ReceiptFixture = Readonly<{
  eligibilityId: string
  id: string
  clientId: string
  source: 'demo-fixture'
  date: string
  vendor: string
  amountCents: number
  description: string
  evidence: Readonly<{ schema: 'ledgerops-demo-fixture-v1'; sha256: string }>
}>

const SCHEMA = 'ledgerops-demo-fixture-v1' as const
type FixtureIdentity = Readonly<{ eligibilityId: string; clientId: string; id: string; sha256: string }>
const eligible: readonly FixtureIdentity[] = Object.freeze([
  Object.freeze({ eligibilityId: 'receipt-fixture-v1:6af68b16-169d-48e0-af16-754a9bfe06ad', clientId: 'green-leaf-landscaping', id: 'green-leaf-landscaping-card-supplies-202608', sha256: 'b2be17bdaa15f3deedc99f582d9908f605e0217230009c1a78d946785375f8ce' }),
  Object.freeze({ eligibilityId: 'receipt-fixture-v1:e45cb1e8-c5e7-459a-a6c7-31732e1707fb', clientId: 'smith-construction', id: 'smith-construction-card-supplies-202608', sha256: '92724f4c2478500ddda63c8db1abdabcc5643e8dfdf43b875b6ad8a2e6e0e846' }),
  Object.freeze({ eligibilityId: 'receipt-fixture-v1:2b35cb4a-0b0c-4746-96cf-3f61a5db817c', clientId: 'johnson-dental', id: 'johnson-dental-card-supplies-202608', sha256: '91a81ee820ba2ccd37fd043c041c0dffe79281178813a0b5bdd5b8953175cd84' }),
  Object.freeze({ eligibilityId: 'receipt-fixture-v1:4beaf61d-a1fa-4f89-9d52-32924450b4df', clientId: 'acme-consulting', id: 'acme-consulting-card-supplies-202608', sha256: '3bdb74491409081bb643c1e1a2f03f390ff1f502f4cf18aa452e77d85eac1657' }),
])

export function validateReceiptFixtureIdentities(identities: readonly FixtureIdentity[]): void {
  const keys = new Set<string>()
  const transactionIds = new Set<string>()
  for (const item of identities) {
    if (!/^receipt-fixture-v1:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(item.eligibilityId)
      || !item.clientId || !item.id || !/^[0-9a-f]{64}$/.test(item.sha256)
      || keys.has(item.eligibilityId) || transactionIds.has(item.id)) {
      throw new Error('Receipt fixture eligibility identities are invalid or ambiguous.')
    }
    keys.add(item.eligibilityId)
    transactionIds.add(item.id)
  }
  if ([...keys].some((key) => transactionIds.has(key))) {
    throw new Error('Receipt fixture eligibility identities are invalid or ambiguous.')
  }
}

export type ReceiptFixtureLookup =
  | { ok: true; transaction: ReceiptFixture }
  | { ok: false; reason: 'unsupported-source' | 'unsupported-identity' }

/**
 * The eligibility ID is a lookup key, not a credential or evidence from the caller.
 * This lookup never accepts browser transaction data or authorizes a match.
 */
export function lookupReceiptFixture(source: string, clientId: string, eligibilityId: string): ReceiptFixtureLookup {
  if (source !== 'demo-fixture') return { ok: false, reason: 'unsupported-source' }
  validateReceiptFixtureIdentities(eligible)
  const expected = eligible.find((item) => item.clientId === clientId && item.eligibilityId === eligibilityId)
  if (!expected) return { ok: false, reason: 'unsupported-identity' }

  const matches = OTHER_DEMO_COMPANIES.flatMap((company) =>
    company.transactions.filter((transaction) => transaction.id === expected.id).map((transaction) => ({ company, transaction })))
  if (matches.length !== 1 || matches[0].company.clientId !== clientId) {
    throw new Error('Receipt fixture identity or ownership is ambiguous.')
  }
  if (OTHER_DEMO_COMPANIES.some((company) => company.transactions.some((transaction) => transaction.id === eligibilityId))) {
    throw new Error('Receipt fixture eligibility identity conflicts with a transaction ID.')
  }
  const { transaction } = matches[0]
  if (!isValidIsoDate(transaction.date) || !transaction.payee.trim() || !transaction.description.trim()
    || !Number.isSafeInteger(transaction.amountCents) || transaction.amountCents <= 0) {
    throw new Error('Receipt fixture contains invalid evidence.')
  }
  const sha256 = createHash('sha256')
    .update(JSON.stringify([SCHEMA, clientId, transaction.id, transaction.date, transaction.payee, transaction.amountCents, transaction.description]))
    .digest('hex')
  if (sha256 !== expected.sha256) throw new Error('Receipt fixture evidence has changed.')

  return {
    ok: true,
    transaction: Object.freeze({
      eligibilityId, id: transaction.id, clientId, source: 'demo-fixture', date: transaction.date,
      vendor: transaction.payee, amountCents: transaction.amountCents, description: transaction.description,
      evidence: Object.freeze({ schema: SCHEMA, sha256 }),
    }),
  }
}
