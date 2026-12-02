import { createHmac, randomUUID } from 'node:crypto'

export const COMPANY_LEDGER_CONTEXT_SECRET_ENV = 'LEDGEROPS_LEDGER_CONTEXT_SECRET'
export const COMPANY_LEDGER_CONTEXT_SETTING = 'ledgerops.company_context'
const contextLifetimeMs = 30_000

export type CompanyLedgerContextIdentity = {
  issuer: string
  subject: string
  firmId: string
  userId: string
}

export function companyLedgerContextSecret(environment: NodeJS.ProcessEnv = process.env) {
  const value = environment[COMPANY_LEDGER_CONTEXT_SECRET_ENV]
  if (!value || !/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error(`${COMPANY_LEDGER_CONTEXT_SECRET_ENV} must contain exactly 32 random bytes encoded as 64 hexadecimal characters.`)
  }
  return Buffer.from(value, 'hex')
}

export function createCompanyLedgerContextToken(
  identity: CompanyLedgerContextIdentity,
  companyId: string,
  secret: Buffer,
  nowMs = Date.now(),
) {
  if (secret.length !== 32) throw new TypeError('Company ledger context key must contain 32 bytes.')
  const claims = {
    firmId: identity.firmId,
    companyId,
    userId: identity.userId,
    issuer: identity.issuer,
    subject: identity.subject,
    issuedAt: nowMs,
    expiresAt: nowMs + contextLifetimeMs,
    nonce: randomUUID(),
  }
  const payload = Buffer.from(JSON.stringify(claims), 'utf8')
  const signature = createHmac('sha256', secret).update(payload).digest('hex')
  return `${payload.toString('base64url')}.${signature}`
}
