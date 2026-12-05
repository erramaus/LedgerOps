import { useEffect, useState } from 'react'
import { AccountingWorkspace } from './AccountingWorkspace'
import { createAccountingWorkspaceApiProvider } from './services/accountingWorkspaceApi'
import { apiFetch } from './services/apiClient'
import { authService } from './services/authService'

const apiProvider = createAccountingWorkspaceApiProvider()
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function AccountingWorkspaceSelector({ company, devBypass }: {
  company: { id: string; name: string } | null
  devBypass: boolean
}) {
  const [mode, setMode] = useState<'fictional' | 'connected'>('fictional')
  const [connected, setConnected] = useState<{ id: string; name: string } | null>(null)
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
      if (active) setConnected({ id: value.id, name: value.name })
    }
    load().catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'The local workspace is unavailable.') })
    return () => { active = false }
  }, [mode, devBypass, retry])

  return <>
    <label>Workspace data provider
      <select value={mode} onChange={(event) => setMode(event.target.value === 'connected' ? 'connected' : 'fictional')}>
        <option value="fictional">Fictional Preview</option>
        <option value="connected">Connected PostgreSQL</option>
      </select>
    </label>
    {mode === 'fictional'
      ? company ? <AccountingWorkspace key={company.id} companyId={company.id} companyName={company.name} />
        : <div className="data-state-message">Select a company above to open its fictional accounting workspace.</div>
      : error ? <div role="alert" className="data-state-message error">{error} <button type="button" className="text-button" onClick={() => setRetry((value) => value + 1)}>Try again</button></div>
        : connected ? <AccountingWorkspace key={connected.id} companyId={connected.id} companyName={connected.name} provider={apiProvider} mode="local-api" />
          : <p role="status">Checking local company access...</p>}
  </>
}
