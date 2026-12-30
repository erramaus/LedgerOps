import { createHash } from 'node:crypto'

export type EvidenceJson =
  | null
  | boolean
  | number
  | string
  | EvidenceJson[]
  | { [key: string]: EvidenceJson }

export type CompanyReviewSourceRecord = {
  sourceType: 'company-ledger'
  sourceId: string
  version: number
  updatedAt: string
  facts: EvidenceJson
}

export type CompanyReviewFindingSnapshot = {
  firmId: string
  companyId: string
  ruleId: string
  sourceRecords: readonly CompanyReviewSourceRecord[]
}

export type CompanyReviewEvidenceSourceRef = Pick<
  CompanyReviewSourceRecord,
  'sourceType' | 'sourceId' | 'version' | 'updatedAt'
>

export type CompanyReviewEvidence = {
  firmId: string
  companyId: string
  findingId: string
  ruleId: string
  sourceRecords: CompanyReviewEvidenceSourceRef[]
  fingerprint: string
  createdAt: string
  updatedAt: string
}

export type CompanyReviewEvidenceErrorCode = 'INVALID' | 'SCOPE' | 'STALE'

export class CompanyReviewEvidenceError extends Error {
  constructor(readonly code: CompanyReviewEvidenceErrorCode, message: string) {
    super(message)
    this.name = 'CompanyReviewEvidenceError'
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const stableId = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,299}$/

function invalid(message: string): never {
  throw new CompanyReviewEvidenceError('INVALID', message)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return invalid('Evidence facts must contain plain JSON values.')
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return invalid('Evidence facts must contain plain JSON values.')
}

function isoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}

function validateSnapshot(snapshot: CompanyReviewFindingSnapshot) {
  if (!snapshot || typeof snapshot !== 'object'
    || !uuid.test(snapshot.firmId) || !uuid.test(snapshot.companyId)
    || typeof snapshot.ruleId !== 'string' || !stableId.test(snapshot.ruleId)
    || !Array.isArray(snapshot.sourceRecords) || snapshot.sourceRecords.length === 0) {
    invalid('A company-scoped finding with at least one source record is required.')
  }

  const records = snapshot.sourceRecords.map((record) => {
    if (!record || record.sourceType !== 'company-ledger'
      || typeof record.sourceId !== 'string' || !stableId.test(record.sourceId)
      || !Number.isSafeInteger(record.version) || record.version < 1 || record.version > 2147483647
      || !isoTimestamp(record.updatedAt)) {
      invalid('The finding contains an invalid or unsupported source record.')
    }
    canonicalJson(record.facts)
    return record
  }).sort((left, right) => left.sourceType.localeCompare(right.sourceType) || left.sourceId.localeCompare(right.sourceId))

  const identities = records.map((record) => `${record.sourceType}:${record.sourceId}`)
  if (new Set(identities).size !== identities.length) invalid('Source record references must be unique.')

  return records
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

/** Build evidence only from a server-resolved company ledger snapshot; never pass request data here. */
export function buildCompanyReviewEvidence(
  snapshot: CompanyReviewFindingSnapshot,
  now: () => Date = () => new Date(),
): CompanyReviewEvidence {
  const records = validateSnapshot(snapshot)
  const refs = records.map(({ sourceType, sourceId, version, updatedAt }) => ({ sourceType, sourceId, version, updatedAt }))
  const findingId = `finding_${sha256(canonicalJson({
    firmId: snapshot.firmId,
    companyId: snapshot.companyId,
    ruleId: snapshot.ruleId,
    sourceRefs: refs.map(({ sourceType, sourceId }) => ({ sourceType, sourceId })),
  }))}`
  const fingerprint = sha256(canonicalJson({
    firmId: snapshot.firmId,
    companyId: snapshot.companyId,
    findingId,
    ruleId: snapshot.ruleId,
    sourceRecords: records,
  }))
  const created = now()
  if (!(created instanceof Date) || !Number.isFinite(created.getTime())) {
    invalid('Evidence creation time is unavailable.')
  }

  return {
    firmId: snapshot.firmId,
    companyId: snapshot.companyId,
    findingId,
    ruleId: snapshot.ruleId,
    sourceRecords: refs,
    fingerprint,
    createdAt: created.toISOString(),
    updatedAt: records.reduce((latest, record) => record.updatedAt > latest ? record.updatedAt : latest, records[0].updatedAt),
  }
}

/** Recompute from freshly loaded server records and reject stale, altered, or cross-company evidence. */
export function assertCompanyReviewEvidenceCurrent(
  evidence: CompanyReviewEvidence,
  freshSnapshot: CompanyReviewFindingSnapshot,
  expectedScope: { firmId: string; companyId: string },
): void {
  if (evidence.firmId !== expectedScope.firmId || evidence.companyId !== expectedScope.companyId
    || freshSnapshot.firmId !== expectedScope.firmId || freshSnapshot.companyId !== expectedScope.companyId) {
    throw new CompanyReviewEvidenceError('SCOPE', 'Review evidence is outside the authorized company scope.')
  }

  const fresh = buildCompanyReviewEvidence(freshSnapshot, () => new Date(evidence.createdAt))
  const refsMatch = canonicalJson(evidence.sourceRecords) === canonicalJson(fresh.sourceRecords)
  if (evidence.findingId !== fresh.findingId || evidence.ruleId !== fresh.ruleId
    || evidence.fingerprint !== fresh.fingerprint || evidence.updatedAt !== fresh.updatedAt || !refsMatch
    || !isoTimestamp(evidence.createdAt)) {
    throw new CompanyReviewEvidenceError('STALE', 'Review evidence is stale or has been altered.')
  }
}
