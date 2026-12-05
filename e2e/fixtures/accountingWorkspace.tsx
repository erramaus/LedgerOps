import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { AccountingWorkspace } from '../../src/AccountingWorkspace'
import { createFictionalWorkspaceProvider, WorkspaceError, type AccountingWorkspaceProvider } from '../../src/services/accountingWorkspaceProvider'
import { createAccountingWorkspaceApiProvider } from '../../src/services/accountingWorkspaceApi'
import { setCsrfToken } from '../../src/services/apiClient'
import { authService } from '../../src/services/authService'
import '../../src/styles.css'

const base = createFictionalWorkspaceProvider()
const mode = new URLSearchParams(location.search).get('mode')
const provider: AccountingWorkspaceProvider = {
  ...base,
  async load(companyId) {
    if (mode === 'denied') {
      await new Promise((resolve) => setTimeout(resolve, 200))
      throw new WorkspaceError('FORBIDDEN', 'This company is unavailable.')
    }
    const data = await base.load(companyId)
    if (mode === 'local-old') {
      data.accounts = data.accounts.map(({ description: _description, systemManaged: _systemManaged, hasJournalReferences: _hasReferences, ...account }) => account)
    }
    return data
  },
  async create(companyId, input) {
    if (mode === 'conflict') throw new WorkspaceError('CONFLICT', 'This draft changed. Reload before saving.')
    return base.create(companyId, input)
  },
}
const root = document.getElementById('root')
if (!root) throw new Error('Missing fixture root')
const reactRoot = createRoot(root)

function ProviderSwitch({ initialMode, companyId }: { initialMode: 'fictional' | 'api'; companyId: string }) {
  const [selected, setSelected] = useState(initialMode)
  const [session, setSession] = useState<'loading' | 'ready' | 'denied'>('loading')
  const [error, setError] = useState('')
  const [apiProvider] = useState(createAccountingWorkspaceApiProvider)

  useEffect(() => {
    let active = true
    if (selected === 'fictional') {
      setCsrfToken(null)
      return () => { active = false }
    }
    setSession('loading')
    setError('')
    authService.getSession().then((result) => {
      if (!active) { setCsrfToken(null); return }
      if (!result.authenticated || result.devBypass) {
        setCsrfToken(null)
        setError('A real authenticated session is required for the test API.')
        setSession('denied')
        return
      }
      setSession('ready')
    }, () => {
      if (!active) return
      setCsrfToken(null)
      setError('Unable to check the authenticated session.')
      setSession('denied')
    })
    return () => { active = false }
  }, [selected])

  return <>
    <p>Browser test fixture: API responses may be mocked; this is not a local database application.</p>
    <label>Workspace data provider
      <select value={selected} disabled={selected === 'api' && session === 'loading'} onChange={(event) => {
        setSession('loading')
        setSelected(event.target.value === 'api' ? 'api' : 'fictional')
      }}>
        <option value="fictional">Fictional Preview</option>
        <option value="api">Connected Test Database</option>
      </select>
    </label>
    {selected === 'fictional'
      ? <AccountingWorkspace key="fictional" companyId="abc-plumbing" companyName="ABC Plumbing" provider={base} />
      : session === 'loading' ? <p role="status">Checking authenticated session...</p>
        : session === 'denied' ? <p role="alert">{error}</p>
          : <AccountingWorkspace key="api" companyId={companyId} companyName="Fictional test company" provider={apiProvider} mode="test-api" />}
  </>
}

if (mode === 'api' || mode === 'switch') {
  if (import.meta.env.MODE !== 'e2e' || !import.meta.env.DEV) throw new Error('API fixture requires the dedicated E2E server.')
  const companyId = new URLSearchParams(location.search).get('company') ?? ''
  reactRoot.render(<ProviderSwitch initialMode={mode === 'api' ? 'api' : 'fictional'} companyId={companyId} />)
} else {
  reactRoot.render(<AccountingWorkspace companyId="abc-plumbing" companyName="ABC Plumbing" provider={provider} mode={mode === 'local-old' ? 'local-api' : 'fictional'} />)
}
