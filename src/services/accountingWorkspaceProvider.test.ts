import { describe, expect, it } from 'vitest'
import { createFictionalWorkspaceProvider, WorkspaceError } from './accountingWorkspaceProvider'

describe('fictional accounting workspace provider', () => {
  it('manages and audits accounts without allowing duplicate or journal-referenced changes', async () => {
    const provider = createFictionalWorkspaceProvider()
    const company = 'abc-plumbing'
    const input = { code: '7200', name: 'Travel', description: 'Fictional costs', accountClass: 'expense' as const }
    const account = await provider.createAccount!(company, input)
    await expect(provider.createAccount!(company, { ...input, code: '7201', name: 'travel' })).rejects.toMatchObject({ code: 'CONFLICT' })
    const changed = await provider.editAccount!(company, account.id, 1, { ...input, name: 'Travel costs' })
    await expect(provider.archiveAccount!(company, account.id, 1)).rejects.toMatchObject({ code: 'CONFLICT' })
    const period = (await provider.load(company)).periods.find((item) => item.status === 'open')!
    const entry = await provider.create(company, { date: period.startDate, memo: 'Test reference', expectedPeriodVersion: period.version, lines: [
      { accountId: account.id, debitCents: 500, creditCents: 0 },
      { accountId: `${company}-cash`, debitCents: 0, creditCents: 500 },
    ] })
    await provider.remove(company, entry.id, entry.version, 'Fictional cleanup')
    await expect(provider.archiveAccount!(company, account.id, changed.version)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(provider.editAccount!(company, account.id, changed.version, { ...input, code: '7300' })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect((await provider.load(company)).accounts.find((item) => item.id === account.id)?.hasJournalReferences).toBe(true)
    expect((await provider.accountAudit!(company)).map((item) => item.action)).toEqual(['account.update', 'account.create'])
    expect((await provider.load('green-leaf-landscaping')).accounts.some((item) => item.id === account.id)).toBe(false)
  })

  it('scopes accounts and drafts to each company and protects stored data from caller mutation', async () => {
    const provider = createFictionalWorkspaceProvider()
    const abc = await provider.load('abc-plumbing')
    const other = await provider.load('green-leaf-landscaping')
    expect(abc.accounts[0].id).not.toBe(other.accounts[0].id)
    const period = abc.periods.find((item) => item.status === 'open')!
    const entry = await provider.create('abc-plumbing', { date: period.startDate, memo: 'Fictional entry', expectedPeriodVersion: period.version, lines: [
      { accountId: abc.accounts[0].id, debitCents: 500, creditCents: 0 },
      { accountId: abc.accounts[1].id, debitCents: 0, creditCents: 500 },
    ] })
    entry.memo = 'Changed outside provider'
    expect((await provider.load('abc-plumbing')).entries[0].memo).toBe('Fictional entry')
    expect((await provider.load('green-leaf-landscaping')).entries).toEqual([])
    await expect(provider.remove('green-leaf-landscaping', entry.id, 1, 'Testing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(provider.load('unknown-company')).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('enforces versions, valid balanced lines, company accounts, open periods and deletion reason', async () => {
    const provider = createFictionalWorkspaceProvider()
    const data = await provider.load('abc-plumbing')
    const open = data.periods.find((period) => period.status === 'open')!
    const closed = data.periods.find((period) => period.status === 'closed')!
    const lines = [
      { accountId: data.accounts[0].id, debitCents: 500, creditCents: 0 },
      { accountId: data.accounts[1].id, debitCents: 0, creditCents: 500 },
    ]
    const command = { date: open.startDate, memo: 'Draft', expectedPeriodVersion: open.version, lines }
    await expect(provider.create('abc-plumbing', { ...command, expectedPeriodVersion: 99 })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(provider.create('abc-plumbing', { ...command, date: closed.startDate })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(provider.create('abc-plumbing', { ...command, lines: [lines[0], { ...lines[1], creditCents: 100 }] })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(provider.create('abc-plumbing', { ...command, lines: [lines[0], { ...lines[1], accountId: 'other-company-cash' }] })).rejects.toMatchObject({ code: 'INVALID' })
    const entry = await provider.create('abc-plumbing', command)
    const updated = await provider.edit('abc-plumbing', entry.id, { expectedVersion: 1, memo: 'Updated', lines })
    expect(updated.version).toBe(2)
    await expect(provider.edit('abc-plumbing', entry.id, { expectedVersion: 1, memo: 'Stale', lines })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(provider.remove('abc-plumbing', entry.id, 2, ' ')).rejects.toBeInstanceOf(WorkspaceError)
    await provider.remove('abc-plumbing', entry.id, 2, 'Duplicate')
    expect((await provider.load('abc-plumbing')).entries).toEqual([])
  })
})
