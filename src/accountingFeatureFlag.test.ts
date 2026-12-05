import { afterEach, describe, expect, it } from 'vitest'
import type { ConfigEnv, UserConfig } from 'vite'
import config from '../vite.config'

const original = process.env.LEDGEROPS_DEV_ACCOUNTING_WORKSPACE
const originalNodeEnv = process.env.NODE_ENV
afterEach(() => {
  if (original === undefined) delete process.env.LEDGEROPS_DEV_ACCOUNTING_WORKSPACE
  else process.env.LEDGEROPS_DEV_ACCOUNTING_WORKSPACE = original
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv
})
const flag = (command: 'build' | 'serve', mode: string, isPreview = false) => {
  const resolved = typeof config === 'function' ? config({ command, mode, isSsrBuild: false, isPreview } as ConfigEnv) : config
  return (resolved as UserConfig).define?.__LEDGEROPS_ACCOUNTING_DEV__
}
describe('development accounting workspace flag', () => {
  it('requires explicit opt-in and a development server mode', () => {
    process.env.NODE_ENV = 'development'
    delete process.env.LEDGEROPS_DEV_ACCOUNTING_WORKSPACE
    expect(flag('serve', 'development')).toBe('false')
    process.env.LEDGEROPS_DEV_ACCOUNTING_WORKSPACE = 'true'
    expect(flag('serve', 'development')).toBe('true')
    expect(flag('serve', 'e2e')).toBe('true')
    expect(flag('serve', 'production')).toBe('false')
    expect(flag('serve', 'render')).toBe('false')
    expect(flag('serve', 'development', true)).toBe('false')
    process.env.NODE_ENV = 'production'
    expect(flag('serve', 'development')).toBe('false')
  })
  it('cannot be enabled in any production build even with the flag set', () => {
    process.env.LEDGEROPS_DEV_ACCOUNTING_WORKSPACE = 'true'
    for (const mode of ['production', 'development', 'render', 'e2e']) expect(flag('build', mode)).toBe('false')
  })
})
