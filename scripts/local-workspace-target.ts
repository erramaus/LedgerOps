export type LocalWorkspace = 'business' | 'bookkeeper'

export function localWorkspace(value: string | undefined): LocalWorkspace {
  if (value === undefined || value === 'business') return 'business'
  if (value === 'bookkeeper') return value
  throw new Error('Local workspace must be business or bookkeeper.')
}

export function localWorkspaceDatabase(workspace: LocalWorkspace) {
  return workspace === 'business' ? 'ledgerops_workspace_dev' : 'ledgerops_bookkeeper_dev'
}

export function localWorkspaceDirectory(workspace: LocalWorkspace) {
  return workspace === 'business' ? 'accounting-dev' : 'accounting-bookkeeper'
}

export function bookkeeperDatabaseAction(
  settingsCreated: boolean,
  databaseExists: boolean,
  actualMarker: string | null,
  expectedMarker: string,
): 'create' | 'use' {
  if (databaseExists) {
    if (actualMarker !== expectedMarker) throw new Error('The Bookkeeper database already exists but does not belong to these settings. No changes were made.')
    return 'use'
  }
  if (!settingsCreated) throw new Error('The existing Bookkeeper database is missing. Refusing to recreate it.')
  return 'create'
}

export function matchesLocalWorkspaceUrl(value: string, workspace: LocalWorkspace, role: 'ledger' | 'management') {
  try {
    const url = new URL(value)
    const rolePattern = role === 'ledger' ? /^ledgerops_workspace_[a-f0-9]{12}$/ : /^ledgerops_management_[a-f0-9]{12}$/
    return ['postgres:', 'postgresql:'].includes(url.protocol)
      && url.hostname === '127.0.0.1' && url.port === '55432'
      && url.pathname === `/${localWorkspaceDatabase(workspace)}` && !url.search && !url.hash
      && rolePattern.test(decodeURIComponent(url.username))
  } catch {
    return false
  }
}
