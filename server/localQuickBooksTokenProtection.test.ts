import { describe, expect, it } from 'vitest'
import { windowsUserTokenProtection } from './localQuickBooksTokenProtection.js'

describe.skipIf(process.platform !== 'win32')('local QuickBooks Windows token protection', () => {
  it('protects and reopens fictional token data and rejects corruption', async () => {
    const original = Buffer.from('fictional-token-not-real-72db7e')
    const protectedValue = await windowsUserTokenProtection.protect(original)
    expect(protectedValue.includes(original)).toBe(false)
    expect(await windowsUserTokenProtection.unprotect(protectedValue)).toEqual(original)
    const corrupted = Buffer.from(protectedValue)
    corrupted[corrupted.length - 1] ^= 1
    await expect(windowsUserTokenProtection.unprotect(corrupted)).rejects.toThrow('token protection failed')
  })
})
