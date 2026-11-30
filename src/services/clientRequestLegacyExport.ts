import type { ClientDocument, ClientRequest } from './bookkeepingTypes'
import type { PortalAuditEvent } from './clientPortal'

export function serializeLegacyClientRequests(requests: ClientRequest[], documents: ClientDocument[], activity: PortalAuditEvent[]) {
  return JSON.stringify({
    format: 'ledgerops-legacy-client-requests-session',
    version: 1,
    description: 'Untrusted session data and demo fixtures; not imported into server storage.',
    requests,
    documents,
    activity,
  }, null, 2)
}

export function downloadLegacyClientRequests(requests: ClientRequest[], documents: ClientDocument[], activity: PortalAuditEvent[]) {
  const content = serializeLegacyClientRequests(requests, documents, activity)
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = 'ledgerops-legacy-client-requests-session.json'
    link.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}
