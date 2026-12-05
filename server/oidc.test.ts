import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLocalOidcProvider } from './oidc.js'

const settings = {
  issuerUrl: 'http://localhost:18080/realms/ledgerops-local',
  redirectUri: 'http://localhost:5173/api/auth/callback',
  clientId: 'fictional-local-client',
  clientSecret: 'fictional-local-secret',
}

afterEach(() => vi.unstubAllEnvs())

describe('local-only OIDC configuration', () => {
  it('accepts explicit localhost development configuration', () => {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('CI', '')
    expect(createLocalOidcProvider(settings).beginLogin).toBeTypeOf('function')
  })

  it.each([
    ['production', settings],
    ['development', { ...settings, issuerUrl: 'http://example.invalid/realms/local' }],
    ['development', { ...settings, redirectUri: 'https://example.invalid/api/auth/callback' }],
  ])('refuses non-local or non-development OIDC', (nodeEnv, input) => {
    vi.stubEnv('NODE_ENV', nodeEnv)
    expect(() => createLocalOidcProvider(input)).toThrow('restricted to localhost')
  })

  it('refuses a deployment environment', () => {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('CI', 'true')
    expect(() => createLocalOidcProvider(settings)).toThrow('restricted to localhost')
  })
})
