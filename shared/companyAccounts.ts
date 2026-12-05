import type { AccountClass } from './accounting.js'

export const ACCOUNT_CLASSES: readonly AccountClass[] = [
  'asset', 'liability', 'equity', 'income', 'cogs', 'expense', 'other_income', 'other_expense',
]

export type AccountInput = {
  code: string
  name: string
  description: string
  accountClass: AccountClass
}

export function validateAccountInput(input: AccountInput): string | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,39}$/.test(input.code)) {
    return 'Account number must be 1-40 letters, numbers, or . _ : - characters and start with a letter or number.'
  }
  if (!input.name.trim() || input.name.length > 200) return 'Enter an account name of at most 200 characters.'
  if (input.description.length > 1000) return 'Account descriptions must be at most 1,000 characters.'
  if (!ACCOUNT_CLASSES.includes(input.accountClass)) return 'Choose a valid account type.'
  return null
}
