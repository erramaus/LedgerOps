import type { FirmMembership, FirmStore } from './firmStore.js'
import { validateOidcIdentity } from './firmStore.js'

export type OwnerIdentity = { issuer: string; subject: string }

export function validateOwnerIdentity(identity: OwnerIdentity) {
  validateOidcIdentity(identity.issuer, 2048)
  validateOidcIdentity(identity.subject, 255)
  let issuer: URL
  try { issuer = new URL(identity.issuer) } catch { throw new Error('Invalid OIDC issuer.') }
  const localHttp = issuer.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname)
  if ((!localHttp && issuer.protocol !== 'https:') || issuer.username || issuer.password || issuer.search || issuer.hash) {
    throw new Error('Invalid OIDC issuer.')
  }
  if (!/^[\x20-\x7e]+$/.test(identity.subject)) throw new Error('Invalid OIDC subject.')
}

/** No browser-selected firm is accepted. Multiple active memberships require a future firm selector. */
export async function resolveOwnerMembership(store: Pick<FirmStore, 'activeFirmMemberships'>, identity: OwnerIdentity): Promise<FirmMembership | null> {
  validateOwnerIdentity(identity)
  const memberships = await store.activeFirmMemberships(identity.issuer, identity.subject)
  if (memberships.length !== 1 || memberships[0].role !== 'owner' || memberships[0].status !== 'active') return null
  return memberships[0]
}
