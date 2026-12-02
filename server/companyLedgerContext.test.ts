import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  companyLedgerContextSecret,
  createCompanyLedgerContextToken,
} from './companyLedgerContext.js'

describe('company ledger database context tickets', () => {
  it('requires a 32-byte hexadecimal signing key', () => {
    expect(() => companyLedgerContextSecret({})).toThrow('LEDGEROPS_LEDGER_CONTEXT_SECRET')
    expect(() => companyLedgerContextSecret({
      LEDGEROPS_LEDGER_CONTEXT_SECRET: 'too-short',
    })).toThrow('LEDGEROPS_LEDGER_CONTEXT_SECRET')
    expect(companyLedgerContextSecret({
      LEDGEROPS_LEDGER_CONTEXT_SECRET: 'a'.repeat(64),
    })).toHaveLength(32)
  })

  it('signs short-lived claims scoped to one fictional company and actor', () => {
    const secret = Buffer.alloc(32, 0x31)
    const firmId = randomUUID()
    const companyId = randomUUID()
    const userId = randomUUID()
    const token = createCompanyLedgerContextToken({
      issuer: 'https://identity.example.invalid',
      subject: 'fictional-ledger-user',
      firmId,
      userId,
    }, companyId, secret, 1_800_000_000_000)
    const [payload, signature, extra] = token.split('.')
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>
    expect(extra).toBeUndefined()
    expect(signature).toMatch(/^[0-9a-f]{64}$/)
    expect(claims).toMatchObject({
      firmId,
      companyId,
      userId,
      issuer: 'https://identity.example.invalid',
      subject: 'fictional-ledger-user',
      issuedAt: 1_800_000_000_000,
      expiresAt: 1_800_000_030_000,
    })
    expect(typeof claims.nonce).toBe('string')
  })

  it('rejects keys that do not match the fixed signing-key size', () => {
    expect(() => createCompanyLedgerContextToken({
      issuer: 'https://identity.example.invalid',
      subject: 'fictional-ledger-user',
      firmId: randomUUID(),
      userId: randomUUID(),
    }, randomUUID(), Buffer.alloc(31))).toThrow('32 bytes')
  })
})
