import { useEffect, useState } from 'react'
import { AccountingWorkspace } from './AccountingWorkspace'
import { createAccountingWorkspaceApiProvider } from './services/accountingWorkspaceApi'
import { apiFetch } from './services/apiClient'
import { authService } from './services/authService'
import { listLocalClients, LocalClientApiError, type LocalClient } from './services/localClientApi'

const apiProvider = createAccountingWorkspaceApiProvider()
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function AccountingWorkspaceSelector({ company, connectedCompany, onConnectedCompanyChange, devBypass }: {
  company: { id: string; name: string } | null
  connectedCompany: { id: string; name: string } | null
  onConnectedCompanyChange: (company: { id: string; name: string } | null) => void
  devBypass: boolean
}) {
  const [mode, setMode] = useState<'fictional' | 'connected'>(connectedCompany ? 'connected' : 'fictional')
  const [connected, setConnected] = useState<{ id: string; name: string } | null>(null)
  const [clients, setClients] = useState<LocalClient[]>([])
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (mode !== 'connected') return
    let active = true
    setConnected(null)
    setError('')
    const load = async () => {
      const session = await authService.getSession()
      if (!session.authenticated || session.devBypass || devBypass) throw new Error('A real authenticated session is required.')
      let localClients
      try {
        localClients = await listLocalClients()
      } catch (failure) {
        if (failure instanceof LocalClientApiError) {
          if (failure.status === 401) throw new Error('Your session has expired. Sign in again.')
          if (failure.status === 403) throw new Error('Access to the local company was denied. Check your company permissions.')
          if (failure.status === 503) throw new Error('The local accounting service is unavailable. Restart the local launcher and check its terminal if the problem continues.')
        }
        throw failure
      }
      if (localClients) {
        const activeClients = localClients.clients.filter((client) => !client.archived)
        setClients(activeClients)
        const selected = activeClients.find((client) => client.id === connectedCompany?.id) ?? activeClients[0]
        if (selected) {
          const value = { id: selected.id, name: selected.name }
          if (active) {
            setConnected(value)
            onConnectedCompanyChange(value)
          }
          return
        }
      }
      const response = await apiFetch('/api/local-ledger/company')
      if (!response.ok) {
        if (response.status === 401) throw new Error('Your session has expired. Sign in again.')
        if (response.status === 403) throw new Error('Access to the local company was denied. Check your company permissions.')
        if (response.status === 404) throw new Error('The local accounting endpoint is unavailable. Start the local accounting launcher.')
        if (response.status === 503) throw new Error('The local accounting service is unavailable. Restart the local launcher and check its terminal if the problem continues.')
        throw new Error('The local company could not be loaded. Check the local server.')
      }
      const value: unknown = await response.json()
      if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string'
        || !uuid.test(value.id) || !('name' in value) || typeof value.name !== 'string') {
        throw new Error('The local company response is invalid.')
      }
      if (active) {
        const selected = { id: value.id, name: value.name }
        setConnected(selected)
        onConnectedCompanyChange(selected)
      }
    }
    load().catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'The local workspace is unavailable.') })
    return () => { active = false }
  }, [mode, devBypass, retry, connectedCompany?.id, onConnectedCompanyChange])

  return <>
    <label className="local-company-selector">Workspace data provider
      <select value={mode} onChange={(event) => {
        const next = event.target.value === 'connected' ? 'connected' : 'fictional'
        setMode(next)
        if (next === 'fictional') onConnectedCompanyChange(null)
      }}>
        <option value="fictional">Fictional Preview</option>
        <option value="connected">Connected PostgreSQL</option>
      </select>
    </label>
    {mode === 'fictional'
      ? company ? <AccountingWorkspace key={company.id} companyId={company.id} companyName={company.name} />
        : <div className="data-state-message">Select a company above to open its fictional accounting workspace.</div>
      : error ? <div role="alert" className="data-state-message error">{error} <button type="button" className="text-button" onClick={() => setRetry((value) => value + 1)}>Try again</button></div>
        : connected ? <>
          {clients.length > 1 && <label className="local-company-selector">Connected client
            <select value={connected.id} onChange={(event) => {
              const selected = clients.find((client) => client.id === event.target.value)
              if (!selected) return
              const value = { id: selected.id, name: selected.name }
              setConnected(value)
              onConnectedCompanyChange(value)
            }}>
              {clients.map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}
            </select>
          </label>}
          <AccountingWorkspace key={connected.id} companyId={connected.id} companyName={connected.name} provider={apiProvider} mode="local-api" />
        </>
          : <p role="status">Checking local company access...</p>}
  </>
}
