import { describe, expect, it } from 'vitest'
import { bookkeeperDatabaseAction, localWorkspace, localWorkspaceDatabase, localWorkspaceDirectory, matchesLocalWorkspaceUrl } from '../scripts/local-workspace-target.js'

describe('local accounting workspace targets', () => {
  it('uses separate fixed databases and settings directories', () => {
    expect(localWorkspace(undefined)).toBe('business')
    expect(localWorkspaceDatabase('business')).not.toBe(localWorkspaceDatabase('bookkeeper'))
    expect(localWorkspaceDirectory('business')).not.toBe(localWorkspaceDirectory('bookkeeper'))
  })

  it('rejects unknown workspace names rather than selecting a default', () => {
    expect(() => localWorkspace('Bookkeeper')).toThrow()
    expect(() => localWorkspace('')).toThrow()
  })

  it('refuses to take over or recreate a database without its matching ownership marker', () => {
    const marker = 'ledgerops-local-bookkeeper:fictional-firm'
    expect(bookkeeperDatabaseAction(true, false, null, marker)).toBe('create')
    expect(bookkeeperDatabaseAction(false, true, marker, marker)).toBe('use')
    expect(() => bookkeeperDatabaseAction(true, true, null, marker)).toThrow()
    expect(() => bookkeeperDatabaseAction(false, false, null, marker)).toThrow()
    expect(() => bookkeeperDatabaseAction(false, true, 'other', marker)).toThrow()
  })

  it('refuses cross-workspace, remote, wrong-role, and parameterized database URLs', () => {
    const ledger = 'postgresql://ledgerops_workspace_012345abcdef:fixture@127.0.0.1:55432/ledgerops_bookkeeper_dev'
    const management = 'postgresql://ledgerops_management_012345abcdef:fixture@127.0.0.1:55432/ledgerops_bookkeeper_dev'
    expect(matchesLocalWorkspaceUrl(ledger, 'bookkeeper', 'ledger')).toBe(true)
    expect(matchesLocalWorkspaceUrl(management, 'bookkeeper', 'management')).toBe(true)
    expect(matchesLocalWorkspaceUrl(ledger, 'business', 'ledger')).toBe(false)
    expect(matchesLocalWorkspaceUrl(ledger, 'bookkeeper', 'management')).toBe(false)
    expect(matchesLocalWorkspaceUrl(ledger.replace('127.0.0.1', 'example.invalid'), 'bookkeeper', 'ledger')).toBe(false)
    expect(matchesLocalWorkspaceUrl(`${ledger}?host=example.invalid`, 'bookkeeper', 'ledger')).toBe(false)
  })
})
