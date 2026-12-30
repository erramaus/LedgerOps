import { useEffect, useState } from 'react'
import type { ReportId, ReportTable } from '../shared/accounting'
import type { QbReportJson } from '../shared/qbReports'
import { LocalBookkeepingPage } from './LocalBookkeepingPages'
import { listLocalClients, type LocalClient } from './services/localClientApi'
import { localMoney, localQuickBooksGet, parseLocalReport } from './services/localQuickBooksData'
import { REPORT_IDS, REPORT_TITLES } from './services/periodReports'

type Client = Pick<LocalClient, 'id' | 'name'>
type View = 'Dashboard' | 'Transactions' | 'Reconcile' | 'Receivables' | 'Payables' | 'Reports' | 'Bookkeeping Review' | 'Month End'
const views: readonly View[] = ['Dashboard', 'Transactions', 'Reconcile', 'Receivables', 'Payables', 'Reports', 'Bookkeeping Review', 'Month End']
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export function LocalClientScopeSelector({ client, onChange, onExit }: { client: Client; onChange: (client: Client) => void; onExit: () => void }) {
  const [clients, setClients] = useState<LocalClient[] | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    setClients(null)
    setError('')
    void listLocalClients().then((result) => {
      if (!active) return
      if (!result || !result.clients.some((item) => item.id === client.id && !item.archived)) {
        setError('The selected local client is unavailable or access was removed.')
        return
      }
      setClients(result.clients.filter((item) => !item.archived))
    }).catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'Local clients could not be loaded.') })
    return () => { active = false }
  }, [client.id, retry])
  return <div className="global-source-area">
    {clients && <label>Local client
      <select value={client.id} onChange={(event) => {
        const selected = clients.find((item) => item.id === event.target.value)
        if (selected) onChange({ id: selected.id, name: selected.name })
      }}>{clients.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
    </label>}
    {error && <span role="alert">{error} <button type="button" onClick={() => setRetry((value) => value + 1)}>Retry</button></span>}
    {!clients && !error && <span role="status">Checking local clients...</span>}
    <span className="source-badge quickbooks">Local Sandbox · Read-only</span>
    <button type="button" className="text-button" onClick={onExit}>Exit local client</button>
  </div>
}

export function isLocalQuickBooksView(view: string): view is View {
  return views.some((item) => item === view)
}

export function LocalQuickBooksWorkspace({ client, view }: { client: Client; view: View }) {
  return <div className="page-content">
    <section className="welcome-row"><div><h2>{view}</h2><p>{client.name} · QuickBooks Sandbox · Read-only</p></div></section>
    {view === 'Reports' ? <LocalReports clientId={client.id} /> : <LocalBookkeepingPage clientId={client.id} view={view} />}
  </div>
}

function LocalReports({ clientId }: { clientId: string }) {
  const today = new Date().toISOString().slice(0, 10)
  const [report, setReport] = useState<ReportId>('profit-loss')
  const [start, setStart] = useState(`${today.slice(0, 8)}01`)
  const [end, setEnd] = useState(today)
  const [table, setTable] = useState<ReportTable | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setTable(null)
    setError('')
    if (!start || !end || start > end) { setError('Choose valid report dates.'); return () => { active = false } }
    void localQuickBooksGet(`/api/local-quickbooks/${encodeURIComponent(clientId)}/report?report=${encodeURIComponent(report)}&start=${start}&end=${end}`, controller.signal).then((value) => {
      if (!object(value) || !object(value.Header) || !object(value.Columns) || !object(value.Rows)) throw new Error('QuickBooks returned an invalid report.')
      const parsed = parseLocalReport(report, REPORT_TITLES[report], value as QbReportJson, start, end)
      if (active) setTable(parsed)
    }).catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'The report could not be loaded.') })
    return () => { active = false; controller.abort() }
  }, [clientId, report, start, end, retry])
  return <section className="panel">
    <label>Report <select value={report} onChange={(event) => {
      const selected = REPORT_IDS.find((item) => item === event.target.value)
      if (selected) setReport(selected)
    }}>{REPORT_IDS.map((item) => <option key={item} value={item}>{REPORT_TITLES[item]}</option>)}</select></label>
    <label>Start <input type="date" value={start} onChange={(event) => setStart(event.target.value)} /></label>
    <label>End <input type="date" value={end} onChange={(event) => setEnd(event.target.value)} /></label>
    {error ? <p role="alert">{error} <button type="button" onClick={() => setRetry((value) => value + 1)}>Retry</button></p>
      : !table ? <p role="status">Loading report...</p> : <>
        <p>Figures are supplied by QuickBooks; checks do not establish that the books are complete or correct.</p>
        <p>Currency: {table.meta?.currency || 'Unavailable'}. Dates: {table.meta?.start || 'Unavailable'} to {table.meta?.end || 'Unavailable'}.</p>
        <section className="report-checks"><ul className="report-check-list">{table.checks.map((check) => <li key={check.id} className={check.status}>{check.status}: {check.label}{table.meta?.currency === 'USD' ? ` — ${check.detail}` : ''}</li>)}</ul></section>
        <div className="report-table local-qb-report" role="table" aria-label={table.title} style={{ ['--report-columns' as string]: table.columns.length }}>
          <div className="report-table-row heading" role="row"><span role="columnheader">Account</span>{table.columns.map((column) => <span role="columnheader" key={column.key}>{column.label}</span>)}</div>
          {table.rows.map((row) => <div role="row" className={`report-table-row ${row.style}`} key={row.key} style={{ ['--report-level' as string]: row.level }}>
            <span role="cell" className="report-label">{row.label}</span>{row.cells.map((cell, index) => <span role="cell" key={index}>{row.style === 'heading' ? '' : localMoney(cell === null ? null : cell / 100, table.meta?.currency || '')}</span>)}
          </div>)}
        </div>
      </>}
  </section>
}
