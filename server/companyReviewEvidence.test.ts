import { describe, expect, it } from 'vitest'
import {
  assertCompanyReviewEvidenceCurrent,
  buildCompanyReviewEvidence,
  CompanyReviewEvidenceError,
  type CompanyReviewFindingSnapshot,
} from './companyReviewEvidence.js'

const firmId = '1c909590-6d3b-41af-a890-26623cc4a1db'
const companyId = 'f7c4c7cc-5de0-4cdf-89cb-0148674618f5'
const otherCompanyId = '65c133e5-2f2c-4bc7-94f8-a90cc9d7e467'
const now = () => new Date('2026-12-01T12:00:00.000Z')

const snapshot = (overrides: Partial<CompanyReviewFindingSnapshot> = {}): CompanyReviewFindingSnapshot => ({
  firmId,
  companyId,
  ruleId: 'uncategorized-transaction',
  sourceRecords: [{
    sourceType: 'company-ledger',
    sourceId: 'fictional-ledger-entry-42',
    version: 3,
    updatedAt: '2026-12-01T11:00:00.000Z',
    facts: { amountCents: 12500, accountId: null, payee: 'Fictional Supply Co.' },
  }],
  ...overrides,
})

describe('trusted company review evidence contract', () => {
  it('creates stable company-scoped finding IDs and SHA-256 fingerprints from source data', () => {
    const first = buildCompanyReviewEvidence(snapshot(), now)
    const reorderedFacts = buildCompanyReviewEvidence(snapshot({
      sourceRecords: [{
        ...snapshot().sourceRecords[0],
        facts: { payee: 'Fictional Supply Co.', accountId: null, amountCents: 12500 },
      }],
    }), now)

    expect(first.findingId).toBe(reorderedFacts.findingId)
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(first.fingerprint).toBe(reorderedFacts.fingerprint)
    expect(first).toMatchObject({
      firmId,
      companyId,
      ruleId: 'uncategorized-transaction',
      sourceRecords: [{
        sourceType: 'company-ledger',
        sourceId: 'fictional-ledger-entry-42',
        version: 3,
        updatedAt: '2026-12-01T11:00:00.000Z',
      }],
      createdAt: '2026-12-01T12:00:00.000Z',
      updatedAt: '2026-12-01T11:00:00.000Z',
    })
  })

  it('rejects missing, duplicate, malformed, or unsupported source records', () => {
    expect(() => buildCompanyReviewEvidence(snapshot({ sourceRecords: [] }), now)).toThrow(CompanyReviewEvidenceError)
    expect(() => buildCompanyReviewEvidence(snapshot({
      sourceRecords: [
        ...snapshot().sourceRecords,
        snapshot().sourceRecords[0],
      ],
    }), now)).toThrow('Source record references must be unique.')
    expect(() => buildCompanyReviewEvidence(snapshot({
      sourceRecords: [{ ...snapshot().sourceRecords[0], sourceType: 'demo-fixture' } as never],
    }), now)).toThrow('invalid or unsupported source record')
    expect(() => buildCompanyReviewEvidence(snapshot({
      sourceRecords: [{ ...snapshot().sourceRecords[0], version: 0 }],
    }), now)).toThrow('invalid or unsupported source record')
  })

  it('rejects cross-company and cross-firm evidence scopes', () => {
    const evidence = buildCompanyReviewEvidence(snapshot(), now)
    expect(() => assertCompanyReviewEvidenceCurrent(evidence, snapshot(), { firmId, companyId: otherCompanyId }))
      .toThrow('outside the authorized company scope')
    expect(() => assertCompanyReviewEvidenceCurrent(evidence, snapshot({ companyId: otherCompanyId }), { firmId, companyId }))
      .toThrow('outside the authorized company scope')
    expect(() => assertCompanyReviewEvidenceCurrent(evidence, snapshot(), {
      firmId: '4c4ae79e-c412-41e5-b674-e4dbf04d46d1',
      companyId,
    })).toThrow('outside the authorized company scope')
  })

  it('detects changed source versions and source contents as stale evidence', () => {
    const evidence = buildCompanyReviewEvidence(snapshot(), now)
    const changedVersion = snapshot({
      sourceRecords: [{ ...snapshot().sourceRecords[0], version: 4, updatedAt: '2026-12-01T11:30:00.000Z' }],
    })
    const changedFacts = snapshot({
      sourceRecords: [{ ...snapshot().sourceRecords[0], facts: { ...snapshot().sourceRecords[0].facts, accountId: 'expense-9' } }],
    })

    expect(() => assertCompanyReviewEvidenceCurrent(evidence, changedVersion, { firmId, companyId }))
      .toThrow('stale or has been altered')
    expect(() => assertCompanyReviewEvidenceCurrent(evidence, changedFacts, { firmId, companyId }))
      .toThrow('stale or has been altered')
  })

  it('detects altered fingerprints and altered source references', () => {
    const evidence = buildCompanyReviewEvidence(snapshot(), now)
    expect(() => assertCompanyReviewEvidenceCurrent({ ...evidence, fingerprint: 'a'.repeat(64) }, snapshot(), { firmId, companyId }))
      .toThrow('stale or has been altered')
    expect(() => assertCompanyReviewEvidenceCurrent({
      ...evidence,
      sourceRecords: evidence.sourceRecords.map((record) => ({ ...record, version: record.version + 1 })),
    }, snapshot(), { firmId, companyId })).toThrow('stale or has been altered')
  })
})
