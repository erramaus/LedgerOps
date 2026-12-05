import { describe, expect, it } from 'vitest'
import { validateAccountInput } from './companyAccounts'

describe('account input validation', () => {
  const valid = { code: '1000-A', name: 'Fictional account', description: '', accountClass: 'asset' as const }
  it('accepts supported account numbers and required fields', () => {
    expect(validateAccountInput(valid)).toBeNull()
  })
  it('rejects invalid numbers, missing names and oversized descriptions', () => {
    expect(validateAccountInput({ ...valid, code: '1000 2' })).toMatch(/number/)
    expect(validateAccountInput({ ...valid, code: 'x'.repeat(41) })).toMatch(/number/)
    expect(validateAccountInput({ ...valid, name: ' ' })).toMatch(/name/)
    expect(validateAccountInput({ ...valid, description: 'x'.repeat(1001) })).toMatch(/description/)
  })
})
