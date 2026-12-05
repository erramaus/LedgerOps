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

  useEffect(() => {
    if (mode !== 'connected') return
    let active = true
    setConnected(null)
    setError('')
    const load = async () => {
      const session = await authService.getSession()
      if (!session.authenticated || session.devBypass || devBypass) throw new Error('A real authenticated session is required.')
      const response = await apiFetch('/api/local-ledger/company')
      if (!response.ok) throw new Error('The local company is unavailable or access was denied.')
      const value: unknown = await response.json()
      if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string'
        || !uuid.test(value.id) || !('name' in value) || typeof value.name !== 'string') {
        throw new Error('The local company response is invalid.')
      }
      if (active) setConnected({ id: value.id, name: value.name })
    }
    load().catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'The local workspace is unavailable.') })
    return () => { active = false }
  }, [mode, devBypass])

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
      : error ? <div role="alert" className="data-state-message error">{error}</div>
        : connected ? <AccountingWorkspace key={connected.id} companyId={connected.id} companyName={connected.name} provider={apiProvider} mode="local-api" />
          : <p role="status">Checking local company access...</p>}
  </>
}
