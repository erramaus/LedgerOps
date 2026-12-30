import { useEffect, useState } from 'react'
import { apiFetch } from './services/apiClient'

const entities = ['Account', 'Purchase', 'Deposit', 'Payment', 'Transfer', 'CreditCardPayment', 'BillPayment', 'SalesReceipt', 'RefundReceipt', 'JournalEntry', 'Invoice', 'Bill'] as const
type Entity = typeof entities[number]
type RecordItem = { id: string; name: string; date: string; documentNumber: string; amount: number | null; accountType: string }
type Page = { items: RecordItem[]; hasMore: boolean }

async function request(path: string, method = 'GET', body?: object) {
  const response = await apiFetch(path, {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') throw new Error(body.error)
    throw new Error('QuickBooks Sandbox is unavailable.')
  }
  return response
}

export async function localQuickBooksAvailable() {
  const response = await apiFetch('/api/local-quickbooks/availability')
  if (response.status === 404) return false
  if (!response.ok) throw new Error('QuickBooks availability could not be checked.')
  const body: unknown = await response.json()
  if (!body || typeof body !== 'object' || !('enabled' in body) || body.enabled !== true) throw new Error('Invalid QuickBooks availability response.')
  return true
}

export function LocalQuickBooksPanel({ companyId, archived }: { companyId: string; archived: boolean }) {
  const [connected, setConnected] = useState<boolean | null>(null)
  const [requiresReauthorization, setRequiresReauthorization] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [entity, setEntity] = useState<Entity>('Account')
  const [start, setStart] = useState(1)
  const [page, setPage] = useState<Page | null>(null)
  const base = `/api/local-quickbooks/${encodeURIComponent(companyId)}`

  const status = async () => {
    const response = await request(`${base}/status`)
    const body: unknown = await response.json()
    if (!body || typeof body !== 'object' || !('connected' in body) || typeof body.connected !== 'boolean'
      || ('requiresReauthorization' in body && typeof body.requiresReauthorization !== 'boolean')) throw new Error('Invalid QuickBooks status response.')
    setConnected(body.connected)
    setRequiresReauthorization('requiresReauthorization' in body && body.requiresReauthorization === true)
  }

  useEffect(() => { void status().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'QuickBooks status could not be loaded.')) }, [companyId])

  const connect = async () => {
    setBusy(true)
    setError('')
    try {
      const body: unknown = await (await request(`${base}/connect`, 'POST')).json()
      if (!body || typeof body !== 'object' || !('authorizationUrl' in body) || typeof body.authorizationUrl !== 'string') throw new Error('Invalid QuickBooks authorization response.')
      const url = new URL(body.authorizationUrl)
      if (url.origin !== 'https://appcenter.intuit.com' || url.pathname !== '/connect/oauth2') throw new Error('Invalid QuickBooks authorization destination.')
      window.location.assign(url.toString())
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'QuickBooks could not be connected.')
      setBusy(false)
    }
  }

  const disconnect = async () => {
    setBusy(true)
    setError('')
    try {
      await request(`${base}/disconnect`, 'POST')
      setConnected(false)
      setRequiresReauthorization(false)
      setPage(null)
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'QuickBooks could not be disconnected.') }
    finally { setBusy(false) }
  }

  const retryStatus = async () => {
    setBusy(true)
    setError('')
    try { await status() }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'QuickBooks status could not be loaded.') }
    finally { setBusy(false) }
  }

  const forget = async () => {
    if (!window.confirm('First revoke this app’s access in Intuit. This only removes the local connection and cannot verify revocation. Continue?')) return
    setBusy(true)
    setError('')
    try {
      await request(`${base}/forget`, 'POST', { confirmManualRevocation: true })
      setConnected(false)
      setRequiresReauthorization(false)
      setPage(null)
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The local connection could not be removed.') }
    finally { setBusy(false) }
  }

  const load = async (position: number) => {
    setBusy(true)
    setError('')
    setPage(null)
    try {
      const body = await (await request(`${base}/records?entity=${encodeURIComponent(entity)}&start=${position}`)).json() as Page
      if (!Array.isArray(body.items) || typeof body.hasMore !== 'boolean') throw new Error('Invalid QuickBooks records response.')
      setPage(body)
      setStart(position)
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'QuickBooks records could not be loaded.') }
    finally { setBusy(false) }
  }

  return <section className="local-quickbooks-panel" aria-label="QuickBooks Sandbox connection">
    <p><strong>QuickBooks Sandbox:</strong> {connected === null ? error ? 'Unavailable' : 'Checking...' : connected ? requiresReauthorization ? 'Reauthorization required' : 'Connected' : 'Not connected'}</p>
    {requiresReauthorization && <p>This connection predates verified company binding. Disconnect and reconnect it before loading records.</p>}
    {error && <p role="alert" className="inline-error">{error}</p>}
    {error && connected === null && <button type="button" className="secondary-button" disabled={busy} onClick={() => void retryStatus()}>Retry connection status</button>}
    {error && connected !== false && <button type="button" className="text-button" disabled={busy} onClick={() => void forget()}>Remove local connection after manual revocation</button>}
    {connected === false && !archived && <button type="button" className="secondary-button" disabled={busy} onClick={() => void connect()}>Connect Sandbox</button>}
    {connected && <>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => void disconnect()}>Disconnect Sandbox</button>
      {!archived && !requiresReauthorization && <div>
        <label>Sandbox record type
          <select value={entity} onChange={(event) => {
            const selected = entities.find((value) => value === event.target.value)
            if (selected) { setEntity(selected); setPage(null); setStart(1) }
          }}>
            {entities.map((value) => <option key={value} value={value}>{value === 'Account' ? 'Chart of accounts' : value}</option>)}
          </select>
        </label>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => void load(1)}>Load read-only records</button>
        {page && <>
          <p>{page.items.length === 0 ? 'No records on this page.' : `Showing records ${start}–${start + page.items.length - 1}.`}</p>
          <ul>{page.items.map((item, index) => <li key={`${item.id}-${index}`}>
            {[item.name || item.documentNumber || item.id, item.date, item.accountType, item.amount === null ? '' : String(item.amount)].filter(Boolean).join(' · ')}
          </li>)}</ul>
          <button type="button" className="text-button" disabled={busy || start === 1} onClick={() => void load(Math.max(1, start - 100))}>Previous</button>
          <button type="button" className="text-button" disabled={busy || !page.hasMore} onClick={() => void load(start + 100)}>Next</button>
        </>}
      </div>}
    </>}
  </section>
}
