import { describe, expect, it } from 'vitest'
import { authenticatedReviewActorFromSession } from './companyReviewDecisionStore.js'

const session = {
  user: { sub: 'oidc-subject' },
  ownerIdentity: {
    issuer: 'https://issuer.example',
    firmId: '4a901184-b056-4301-8c37-51fb7950805c',
    userId: 'e0d364e2-e7e9-4c58-b6df-74a9cd95e401',
  },
  authenticatedAt: Date.now() - 1_000,
}

describe('authenticated company review actor', () => {
  it('derives an opaque actor only from a live real-owner session', () => {
    const actor = authenticatedReviewActorFromSession(session)
    expect(actor).toEqual({})
    expect(Object.isFrozen(actor)).toBe(true)
    expect('firmId' in actor).toBe(false)
    expect('userId' in actor).toBe(false)
    expect('subject' in actor).toBe(false)
  })

  it.each([
    undefined,
    {},
    { ...session, ownerIdentity: undefined },
    { ...session, user: undefined },
    { ...session, authenticatedAt: undefined },
    { ...session, authenticatedAt: 0 },
    { ...session, authenticatedAt: 3_000 },
    { ...session, ownerIdentity: { ...session.ownerIdentity, issuer: 'not-an-issuer' } },
    { ...session, ownerIdentity: { ...session.ownerIdentity, firmId: 'client-controlled' } },
  ])('rejects missing, invalid or unauthenticated session data', (value) => {
    expect(() => authenticatedReviewActorFromSession(value)).toThrow()
  })

  it('rejects sessions after the absolute authentication lifetime', () => {
    expect(() => authenticatedReviewActorFromSession({
      ...session,
      authenticatedAt: Date.now() - 12 * 60 * 60 * 1000,
    })).toThrow()
  })
})
