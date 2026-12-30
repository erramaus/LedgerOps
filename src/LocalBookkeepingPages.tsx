import { useEffect, useMemo, useState } from 'react'
import { allUnavailable, buildChecklist, known } from '../shared/monthEnd'
import { figureFrom, statementFacts } from '../shared/monthEndFacts'
import { parsePeriodKey, periodEnd } from '../shared/period'
import type { QbReportJson } from '../shared/qbReports'
import { isValidIsoDate, parseMoneyToCents } from '../shared/reconciliation'
import { localIsoDate } from './services/inboxView'
import { apiFetch } from './services/apiClient'
import { LocalStatementImports, StatementImportEvidence } from './LocalStatementImports'
import {
  centsOf, documentStatus, loadLocalList, localMoney, localQuickBooksGet, overdueItems, outstandingTotal, parseLocalReport, purchaseReview,
  type LocalEntity, type LocalRecord, type RecordList,
} from './services/localQuickBooksData'

type View = 'Dashboard' | 'Transactions' | 'Reconcile' | 'Receivables' | 'Payables' | 'Bookkeeping Review' | 'Month End'
type LoadState = { key: string; data?: RecordList; error?: string }
const transactionTypes: LocalEntity[] = ['Purchase', 'Deposit', 'Payment', 'Transfer', 'CreditCardPayment', 'BillPayment', 'SalesReceipt', 'RefundReceipt', 'JournalEntry']

function useRecords(clientId: string, entity: LocalEntity) {
  const [state, setState] = useState<LoadState>({ key: '' })
  const [retry, setRetry] = useState(0)
  const key = `${clientId}:${entity}:${retry}`
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    void loadLocalList(clientId, entity, controller.signal).then((data) => {
      if (active) setState({ key, data })
    }).catch((failure: unknown) => {
      if (active) setState({ key, error: failure instanceof Error ? failure.message : 'Records could not be loaded.' })
    })
    return () => { active = false; controller.abort() }
  }, [clientId, entity, key])
  return { ...(state.key === key ? state : { key }), retry: () => setRetry((value) => value + 1) }
}

function LoadNotice({ state }: { state: ReturnType<typeof useRecords> }) {
  if (state.error) return <p role="alert">{state.error} <button type="button" className="text-button" onClick={state.retry}>Retry</button></p>
  if (!state.data) return <p role="status">Loading QuickBooks records...</p>
  if (!state.data.complete) return <p className="inline-notice">The list is incomplete. Totals and conclusions are unavailable.</p>
  return <p className="muted">Counts matched before and after paging. This is not an atomic snapshot; records can change while loading.</p>
}

const label = (item: LocalRecord) => item.name || item.counterparty || item.documentNumber || item.id
const statusLabel = (status: LocalRecord['categoryStatus']) => status === 'missing' ? 'Needs category review'
  : status === 'categorized' ? 'Account categories present' : 'Category unavailable'

function Metric({ title, value, note }: { title: string; value: string; note: string }) {
  return <div className="metric-card"><span className="metric-label">{title}</span><strong>{value}</strong><span className="metric-note">{note}</span></div>
}

function Dashboard({ clientId }: { clientId: string }) {
  const accounts = useRecords(clientId, 'Account')
  const invoices = useRecords(clientId, 'Invoice')
  const bills = useRecords(clientId, 'Bill')
  const purchases = useRecords(clientId, 'Purchase')
  const purchaseFindings = useMemo(() => purchaseReview(purchases.data?.items ?? []), [purchases.data])
  const today = localIsoDate(new Date())
  const total = (state: ReturnType<typeof useRecords>) => {
    if (!state.data) return 'Unavailable'
    const result = outstandingTotal(state.data)
    return result ? localMoney(result.cents / 100, result.currency) : 'Unavailable'
  }
  return <>
    <div className="metrics-grid">
      <Metric title="Loaded receivable balances" value={total(invoices)} note="Non-atomic read. Unavailable for credits or incomplete or mixed-currency data." />
      <Metric title="Loaded payable balances" value={total(bills)} note="Non-atomic read. Unavailable for credits or incomplete or mixed-currency data." />
      <Metric title="Accounts loaded" value={accounts.data ? `${accounts.data.complete ? '' : 'At least '}${accounts.data.items.length}` : 'Unavailable'} note="Accounts returned by QuickBooks; inactive accounts may be omitted." />
    </div>
    <section className="panel"><h3>Attention items</h3>
      {([['Invoices', invoices], ['Bills', bills]] as const).map(([name, state]) => {
        const found = state.data ? overdueItems(state.data, today) : []
        const uncertain = state.data && (!state.data.complete || state.data.items.some((item) => {
          const balance = centsOf(item.balance)
          return balance === null || (balance > 0 && !isValidIsoDate(item.dueDate))
        }))
        return <div key={name}><h4>{name}</h4><LoadNotice state={state} />
          {state.data && <p>{uncertain ? 'At least ' : ''}{found.length} overdue in the loaded records{uncertain ? '; some records could not be assessed.' : '.'}</p>}
          <ul>{found.slice(0, 5).map((item) => <li key={item.id}>{label(item)} — due {item.dueDate} — {localMoney(item.balance, item.currency)}</li>)}</ul>
        </div>
      })}
      <h4>Accounts</h4><LoadNotice state={accounts} />
      {accounts.data && <ul>{accounts.data.items.slice(0, 5).map((item) => <li key={item.id}>{label(item)} — {localMoney(item.currentBalance, item.currency)}</li>)}</ul>}
      <h4>Purchase review indicators</h4><LoadNotice state={purchases} />
      {purchases.data && <p>{purchaseFindings.filter((entry) => entry.evidence.length > 0).length} purchases have review indicators. Category information may be unavailable for other purchases.</p>}
    </section>
  </>
}

function RecordTable({ items, document, today, onSelect }: { items: LocalRecord[]; document?: boolean; today: string; onSelect?: (item: LocalRecord) => void }) {
  return <div className="local-qb-table-wrap"><table className="local-qb-table"><thead><tr>
    <th>Date</th><th>{document ? 'Document / contact' : 'Transaction'}</th><th>{document ? 'Due' : 'Category'}</th>
    <th>{document ? 'Outstanding' : 'Total'}</th><th>Status</th>{onSelect && <th><span className="sr-only">Details</span></th>}
  </tr></thead><tbody>{items.map((item) => <tr key={item.id}>
    <td>{item.date || 'Unavailable'}</td><td>{label(item)}{item.documentNumber && item.documentNumber !== label(item) ? ` · ${item.documentNumber}` : ''}</td>
    <td>{document ? isValidIsoDate(item.dueDate) ? item.dueDate : 'Unavailable' : item.lines.map((line) => line.category).filter(Boolean).join(', ') || 'Unavailable'}</td>
    <td>{localMoney(document ? item.balance : item.amount, item.currency)}</td>
    <td>{document ? documentStatus(item, today) : statusLabel(item.categoryStatus)}</td>
    {onSelect && <td><button type="button" className="text-button" onClick={() => onSelect(item)}>Details</button></td>}
  </tr>)}</tbody></table>{items.length === 0 && <p>No matching records in the loaded list.</p>}</div>
}

function RecordDetail({ item, onClose }: { item: LocalRecord; onClose: () => void }) {
  return <section className="panel"><div className="panel-heading"><h3>Transaction details</h3><button type="button" className="text-button" onClick={onClose}>Close details</button></div>
    <p>{label(item)} · {item.date || 'Date unavailable'} · {localMoney(item.amount, item.currency)}</p>
    <p>{item.description || 'Description unavailable'}</p><p>{statusLabel(item.categoryStatus)}</p>
    {item.lines.length ? <ul>{item.lines.map((line, index) => <li key={index}>
      {line.description || 'Line description unavailable'} — {line.category || statusLabel(line.categoryStatus)} — {localMoney(line.amount, item.currency)}
    </li>)}</ul> : <p>Line details are unavailable.</p>}
    <p className="muted">Read-only. Changes must be made in QuickBooks.</p>
  </section>
}

function Transactions({ clientId }: { clientId: string }) {
  const [entity, setEntity] = useState<LocalEntity>('Purchase')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('all')
  const [selected, setSelected] = useState<LocalRecord | null>(null)
  const state = useRecords(clientId, entity)
  const items = (state.data?.items ?? []).filter((item) =>
    (category === 'all' || item.categoryStatus === category)
    && [label(item), item.description, item.documentNumber, ...item.lines.map((line) => line.category)].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  return <>
    <section className="panel">
      <div className="local-qb-controls">
        <label>Transaction type <select value={entity} onChange={(event) => {
          const next = transactionTypes.find((type) => type === event.target.value)
          if (next) { setEntity(next); setSelected(null) }
        }}>{transactionTypes.map((type) => <option key={type}>{type}</option>)}</select></label>
        <label>Search loaded records <input value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <label>Category status <select value={category} onChange={(event) => setCategory(event.target.value)}>
          <option value="all">All</option><option value="missing">Needs review</option><option value="categorized">Present</option><option value="unavailable">Unavailable</option>
        </select></label>
      </div>
      <LoadNotice state={state} />
      {state.data && <RecordTable items={items} today={localIsoDate(new Date())} onSelect={setSelected} />}
    </section>
    {selected && <RecordDetail item={selected} onClose={() => setSelected(null)} />}
  </>
}

function Documents({ clientId, entity }: { clientId: string; entity: 'Invoice' | 'Bill' }) {
  const state = useRecords(clientId, entity)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const today = localIsoDate(new Date())
  const items = (state.data?.items ?? []).filter((item) => {
    const status = documentStatus(item, today)
    return (filter === 'all' || (filter === 'overdue' ? status.includes('overdue') : filter === 'outstanding' ? (centsOf(item.balance) ?? 0) > 0 : status === filter))
      && [label(item), item.documentNumber, item.counterparty].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  })
  const total = state.data && outstandingTotal(state.data)
  return <section className="panel">
    <p>Outstanding in loaded records: <strong>{total ? localMoney(total.cents / 100, total.currency) : 'Unavailable'}</strong></p>
    <p className="muted">Totals require complete, single-currency records without unknown balances or credits. A settled balance may include credits or voids; it does not prove a payment.</p>
    <div className="local-qb-controls"><label>Search <input value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>Status <select value={filter} onChange={(event) => setFilter(event.target.value)}><option value="all">All</option><option value="outstanding">Outstanding</option><option value="overdue">Overdue</option><option value="Settled balance">Settled balance</option><option value="Unavailable">Unavailable</option></select></label></div>
    <LoadNotice state={state} />
    {state.data && <RecordTable items={items} document today={today} />}
  </section>
}

function Reconcile({ clientId }: { clientId: string }) {
  const accounts = useRecords(clientId, 'Account')
  const [accountId, setAccountId] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [mode, setMode] = useState<'period' | 'legacy' | 'statements'>('period')
  const candidates = accounts.data?.items.filter((account) => account.accountType === 'Bank' || account.accountType === 'Credit Card') ?? []
  const account = candidates.find((candidate) => candidate.id === accountId)
  return <section className="panel">
    <p>Review only. Save drafts before switching clients or pages. A saved draft is not a completed reconciliation.</p>
    <LoadNotice state={accounts} />
    {accounts.data && <label>Bank or card account <select value={accountId} disabled={saving} onChange={(event) => {
      if (dirty && !window.confirm('Discard unsaved review changes?')) return
      setDirty(false)
      setAccountId(event.target.value)
    }}>
      <option value="">Select an account</option>{candidates.map((item) => <option value={item.id} key={item.id}>{label(item)}{item.active === false ? ' (inactive)' : item.active === null ? ' (active status unavailable)' : ''}</option>)}
    </select></label>}
    {account && <><label>Review workspace <select value={mode} disabled={saving} onChange={(event) => {
      if (dirty && !window.confirm('Discard unsaved review changes?')) return
      setDirty(false)
      setMode(event.target.value === 'legacy' ? 'legacy' : event.target.value === 'statements' ? 'statements' : 'period')
    }}><option value="period">Statement-period history</option><option value="statements">Import statements</option><option value="legacy">Legacy account draft</option></select></label>
      {mode === 'period'
        ? <ReconciliationPeriods key={`${clientId}:${account.id}`} clientId={clientId} account={account} dirty={dirty} onDirty={setDirty} onSaving={setSaving} />
        : mode === 'statements' ? <LocalStatementImports key={`${clientId}:${account.id}`} clientId={clientId} accountId={account.id}
          accountKind={account.accountType === 'Bank' ? 'bank' : 'credit_card'} accountCurrency={account.currency}
          onDirty={setDirty} onSaving={setSaving} />
          : <ReconciliationDraft key={`${clientId}:${account.id}`} clientId={clientId} account={account} onDirty={setDirty} onSaving={setSaving} />}
    </>}
  </section>
}

type PeriodEvent = { periodStart: string; periodEnd: string; version: number; statement: string; checked: string[]; actorId: string; recordedAt: string }

function ReconciliationPeriods({ clientId, account, dirty, onDirty, onSaving }: {
  clientId: string; account: LocalRecord; dirty: boolean; onDirty: (dirty: boolean) => void; onSaving: (saving: boolean) => void
}) {
  const [events, setEvents] = useState<PeriodEvent[] | null>(null)
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [active, setActive] = useState<{ start: string; end: string; version: number } | null>(null)
  const [statement, setStatement] = useState('')
  const [checked, setChecked] = useState<string[]>([])
  const [entity, setEntity] = useState<LocalEntity>('Purchase')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const transactions = useRecords(clientId, entity)
  const path = `/api/local-quickbooks/${encodeURIComponent(clientId)}/reconciliation-history/${encodeURIComponent(account.id)}`
  const checkedSet = useMemo(() => new Set(checked), [checked])
  const loadHistory = async (signal?: AbortSignal): Promise<PeriodEvent[]> => {
    const value = await localQuickBooksGet(path, signal)
    if (!value || typeof value !== 'object' || !('events' in value) || !Array.isArray(value.events)
      || !value.events.every((event: unknown) => event && typeof event === 'object'
        && 'periodStart' in event && typeof event.periodStart === 'string'
        && 'periodEnd' in event && typeof event.periodEnd === 'string'
        && 'version' in event && typeof event.version === 'number' && Number.isSafeInteger(event.version)
        && 'statement' in event && typeof event.statement === 'string'
        && 'checked' in event && Array.isArray(event.checked) && event.checked.every((item: unknown) => typeof item === 'string')
        && 'actorId' in event && typeof event.actorId === 'string'
        && 'recordedAt' in event && typeof event.recordedAt === 'string')) throw new Error('Reconciliation history is invalid.')
    return value.events
  }
  useEffect(() => {
    let activeRequest = true
    const controller = new AbortController()
    void loadHistory(controller.signal).then((history) => { if (activeRequest) setEvents(history) })
      .catch((failure: unknown) => { if (activeRequest) setError(failure instanceof Error ? failure.message : 'History could not be loaded.') })
    return () => { activeRequest = false; controller.abort() }
  }, [path])
  const openPeriod = (periodStart: string, periodEnd: string) => {
    if (!events) return
    if (dirty && !window.confirm('Discard unsaved period changes?')) return
    if (!isValidIsoDate(periodStart) || !isValidIsoDate(periodEnd) || periodStart > periodEnd) {
      setError('Choose a valid statement period.'); return
    }
    const latest = events.find((event) => event.periodStart === periodStart && event.periodEnd === periodEnd)
    setStart(periodStart); setEnd(periodEnd); setActive({ start: periodStart, end: periodEnd, version: latest?.version ?? 0 })
    setStatement(latest?.statement ?? ''); setChecked(latest?.checked ?? []); setError(''); onDirty(false)
  }
  const save = async () => {
    if (!active || saving) return
    setSaving(true); onSaving(true); setError('')
    try {
      const response = await apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodStart: active.start, periodEnd: active.end, statement, checked, version: active.version }) })
      const value: unknown = await response.json()
      if (!response.ok) throw new Error(value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' ? value.error : 'The period draft could not be saved.')
      if (!value || typeof value !== 'object' || !('version' in value) || value.version !== active.version + 1) throw new Error('Save could not be confirmed. Reload history before retrying.')
      setActive(null)
      onDirty(false)
      try {
        const history = await loadHistory()
        setEvents(history)
        setActive({ ...active, version: active.version + 1 })
      } catch {
        setEvents(null)
        throw new Error('The draft was saved, but history could not be refreshed. Reload the page before editing again.')
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The period draft could not be saved.') }
    finally { setSaving(false); onSaving(false) }
  }
  const periods = events?.filter((event, index, list) => list.findIndex((other) =>
    other.periodStart === event.periodStart && other.periodEnd === event.periodEnd) === index) ?? []
  return <section><h3>Statement-period history</h3>
    <p className="muted">Each save records a reviewer and timestamp. Entries are review drafts, not cleared transactions or completed reconciliations.</p>
    {error && <p role="alert">{error}</p>}
    {!events && !error && <p role="status">Loading period history...</p>}
    {events && <><div className="local-qb-controls">
      <label>Statement period start <input type="date" value={start} onChange={(event) => setStart(event.target.value)} /></label>
      <label>Statement period end <input type="date" value={end} onChange={(event) => setEnd(event.target.value)} /></label>
      <button type="button" disabled={saving} onClick={() => openPeriod(start, end)}>Open statement period</button>
    </div>
      {periods.length > 0 && <ul>{periods.map((event) => <li key={`${event.periodStart}:${event.periodEnd}`}>
        {event.periodStart} to {event.periodEnd} — <button type="button" className="text-button" disabled={saving}
          onClick={() => openPeriod(event.periodStart, event.periodEnd)}>Open saved period</button>
      </li>)}</ul>}
      {active && <fieldset disabled={saving}>
        <p>Editing {active.start} to {active.end} · version {active.version}</p>
        <StatementImportEvidence clientId={clientId} accountId={account.id} period={active} />
        <label>Period statement balance {account.currency || '(currency unavailable)'} <input value={statement} inputMode="decimal"
          onChange={(event) => { setStatement(event.target.value); onDirty(true) }} /></label>
        <label>Period transaction type <select value={entity} onChange={(event) => {
          const next = transactionTypes.find((type) => type === event.target.value)
          if (next) setEntity(next)
        }}>{transactionTypes.map((type) => <option key={type}>{type}</option>)}</select></label>
        <LoadNotice state={transactions} />
        <p className="muted">Only supported account references and valid dates are shown; omitted references, undated records and a historical account balance are unavailable.</p>
        {transactions.data && <ul>{transactions.data.items.filter((item) => item.accountIds.includes(account.id)
          && item.date >= active.start && item.date <= active.end).map((item) => {
          const key = `${entity}:${item.id}`
          return <li key={key}><label><input type="checkbox" checked={checkedSet.has(key)} onChange={(event) => {
            const selected = event.target.checked
            setChecked((current) => selected ? [...current, key] : current.filter((value) => value !== key))
            onDirty(true)
          }} /> {label(item)} — {item.date} — {localMoney(item.amount, item.currency)}</label></li>
        })}</ul>}
        <button type="button" onClick={() => void save()}>{saving ? 'Saving...' : 'Save period review'}</button>
        <h4>Saved revisions</h4>
        <ul>{events.filter((event) => event.periodStart === active.start && event.periodEnd === active.end).map((event) =>
          <li key={event.version}>Version {event.version} · reviewer {event.actorId} · {event.recordedAt} · {localMoney(parseMoneyToCents(event.statement) === null ? null : parseMoneyToCents(event.statement)! / 100, account.currency)}</li>)}</ul>
      </fieldset>}
    </>}
  </section>
}

function ReconciliationDraft({ clientId, account, onDirty, onSaving }: { clientId: string; account: LocalRecord; onDirty: (dirty: boolean) => void; onSaving: (saving: boolean) => void }) {
  const [entity, setEntity] = useState<LocalEntity>('Purchase')
  const transactions = useRecords(clientId, entity)
  const [statementDate, setStatementDate] = useState('')
  const [statement, setStatement] = useState('')
  const [checked, setChecked] = useState<string[]>([])
  const checkedSet = useMemo(() => new Set(checked), [checked])
  const [version, setVersion] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [reload, setReload] = useState(0)
  const path = `/api/local-quickbooks/${encodeURIComponent(clientId)}/review-drafts/${encodeURIComponent(account.id)}`
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setVersion(null)
    setError('')
    void localQuickBooksGet(path, controller.signal).then((value) => {
      if (!value || typeof value !== 'object' || !('statementDate' in value) || typeof value.statementDate !== 'string'
        || !('statement' in value) || typeof value.statement !== 'string' || !('checked' in value)
        || !Array.isArray(value.checked) || !value.checked.every((item: unknown) => typeof item === 'string')
        || !('version' in value) || typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 0) {
        throw new Error('The saved review draft is invalid.')
      }
      if (active) {
        setStatementDate(value.statementDate); setStatement(value.statement); setChecked(value.checked)
        setVersion(value.version); onDirty(false)
      }
    }).catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'The review draft could not be loaded.') })
    return () => { active = false; controller.abort() }
  }, [path, reload, onDirty])
  const save = async () => {
    if (version === null || saving) return
    setSaving(true); onSaving(true); setError('')
    try {
      const response = await apiFetch(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statementDate, statement, checked, version }) })
      const value: unknown = await response.json()
      if (!response.ok) throw new Error(value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' ? value.error : 'The review draft could not be saved.')
      if (!value || typeof value !== 'object' || !('version' in value) || typeof value.version !== 'number' || value.version !== version + 1) {
        throw new Error('The saved draft version could not be confirmed. Reload before saving again.')
      }
      setVersion(value.version); onDirty(false)
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The review draft could not be saved.') }
    finally { setSaving(false); onSaving(false) }
  }
  const statementCents = parseMoneyToCents(statement)
  const bookCents = centsOf(account.currentBalance)
  const difference = statementCents !== null && bookCents !== null && Number.isSafeInteger(bookCents - statementCents) ? (bookCents - statementCents) / 100 : null
  const matches = transactions.data?.items.filter((item) => item.accountIds.includes(account.id)) ?? []
  return <>
    {error && <p role="alert">{error} <button type="button" className="text-button" onClick={() => {
      if (window.confirm('Reload the saved draft and discard unsaved changes?')) setReload((value) => value + 1)
    }}>Reload draft</button></p>}
    {version === null && !error && <p role="status">Loading review draft...</p>}
    {version !== null && <fieldset disabled={saving}><div className="local-qb-controls">
      <label>Statement date <input type="date" value={statementDate} onChange={(event) => { setStatementDate(event.target.value); onDirty(true) }} /></label>
      <label>Statement balance {account.currency || '(currency unavailable)'} <input value={statement} onChange={(event) => { setStatement(event.target.value); onDirty(true) }} inputMode="decimal" /></label>
    </div>
    <div className="recon-summary-grid">
      <div><small>Current QuickBooks balance</small><strong>{localMoney(account.currentBalance, account.currency)}</strong></div>
      <div><small>Entered statement balance</small><strong>{statementCents === null ? 'Unavailable' : localMoney(statementCents / 100, account.currency)}</strong></div>
      <div><small>Current books minus today's entered statement</small><strong>{account.accountType === 'Bank' && /^[A-Z]{3}$/.test(account.currency) && statementDate === localIsoDate(new Date()) ? localMoney(difference, account.currency) : 'Unavailable'}</strong></div>
    </div>
    <label>Transaction type <select value={entity} onChange={(event) => {
      const next = transactionTypes.find((type) => type === event.target.value)
      if (next) setEntity(next)
    }}>{transactionTypes.map((type) => <option key={type}>{type}</option>)}</select></label>
      <p className="muted">Only transactions with a supported account reference are shown. Other transaction types or line-level references may be omitted. Checkmarks are draft review notes, not cleared or reconciled status. The comparison uses the current balance, not a historical balance.</p>
      <LoadNotice state={transactions} />
      {transactions.data && <ul>{matches.map((item) => <li key={item.id}><label><input type="checkbox" checked={checkedSet.has(`${entity}:${item.id}`)} onChange={(event) => {
        const next = event.target.checked
        const key = `${entity}:${item.id}`
        setChecked((current) => next ? [...current, key] : current.filter((id) => id !== key))
        onDirty(true)
      }} /> {label(item)} — {item.date || 'Date unavailable'} — {localMoney(item.amount, item.currency)}</label></li>)}</ul>}
      <button type="button" onClick={() => void save()}>{saving ? 'Saving...' : 'Save review draft'}</button>
    </fieldset>}
  </>
}

function Review({ clientId }: { clientId: string }) {
  const purchases = useRecords(clientId, 'Purchase')
  const invoices = useRecords(clientId, 'Invoice')
  const bills = useRecords(clientId, 'Bill')
  const today = localIsoDate(new Date())
  const findings = useMemo(() => purchaseReview(purchases.data?.items ?? []), [purchases.data])
  return <section className="panel"><p>Review indicators, not confirmed errors. Categories are checked only for supported expense lines; duplicate candidates require the same date, amount, currency and counterparty. Unavailable fields are not proof that information is missing in QuickBooks.</p>
    <h3>Purchase categories and unusual amounts</h3><LoadNotice state={purchases} />
    {purchases.data && <><p>{findings.filter((entry) => entry.evidence.length > 0).length} purchases have review indicators.</p>
      <ul>{findings.filter((entry) => entry.evidence.length > 0).map(({ item, evidence }) =>
      <li key={item.id}>{label(item)} — {evidence.join('. ')}. Evidence: {item.date || 'date unavailable'}, {localMoney(item.amount, item.currency)}, {item.counterparty || 'counterparty unavailable'}.</li>)}</ul>
      <p>{purchases.data.items.filter((item) => item.categoryStatus === 'unavailable').length} loaded purchases have unavailable category information. Other transaction types are not checked here.</p></>}
    {([['Overdue invoices', invoices], ['Overdue bills', bills]] as const).map(([title, state]) => <div key={title}><h3>{title}</h3><LoadNotice state={state} />
      {state.data && <ul>{overdueItems(state.data, today).map((item) => <li key={item.id}>{label(item)} — {item.dueDate} — {localMoney(item.balance, item.currency)}</li>)}</ul>}
    </div>)}
    <p className="muted">Review decisions are not stored for local Sandbox connections.</p>
  </section>
}

type StatementReviewEvidence = { fingerprint: string; period: string; sourceCounts: Record<string, number>; netIncomeCents: number; totalAssetsCents: number;
  checks: { report: string; label: string; detail: string }[] }
type StatementEvent = { version: number; action: 'signed' | 'reopened'; actorId: string; recordedAt: string; note: string; evidence: StatementReviewEvidence }
type StatementReviewResult = { state: 'open' | 'current' | 'stale'; evidence: StatementReviewEvidence; history: StatementEvent[] }

function isStatementEvidence(value: unknown): value is StatementReviewEvidence {
  return Boolean(value && typeof value === 'object'
    && 'fingerprint' in value && typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint)
    && 'period' in value && typeof value.period === 'string'
    && 'sourceCounts' in value && value.sourceCounts && typeof value.sourceCounts === 'object'
    && !Array.isArray(value.sourceCounts)
    && Object.values(value.sourceCounts).every((count) => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
    && 'netIncomeCents' in value && typeof value.netIncomeCents === 'number' && Number.isSafeInteger(value.netIncomeCents)
    && 'totalAssetsCents' in value && typeof value.totalAssetsCents === 'number' && Number.isSafeInteger(value.totalAssetsCents)
    && 'checks' in value && Array.isArray(value.checks) && value.checks.every((check: unknown) =>
      check && typeof check === 'object' && 'report' in check && typeof check.report === 'string'
      && 'label' in check && typeof check.label === 'string' && 'detail' in check && typeof check.detail === 'string'))
}

function isStatementEvent(value: unknown): value is StatementEvent {
  return Boolean(value && typeof value === 'object' && 'version' in value && typeof value.version === 'number'
    && Number.isSafeInteger(value.version) && 'action' in value && (value.action === 'signed' || value.action === 'reopened')
    && 'actorId' in value && typeof value.actorId === 'string' && 'recordedAt' in value && typeof value.recordedAt === 'string'
    && 'note' in value && typeof value.note === 'string' && 'evidence' in value && isStatementEvidence(value.evidence))
}

function StatementReview({ clientId, period }: { clientId: string; period: string }) {
  const [history, setHistory] = useState<StatementEvent[] | null>(null)
  const [review, setReview] = useState<StatementReviewResult | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [reason, setReason] = useState('')
  const [reload, setReload] = useState(0)
  const path = `/api/local-quickbooks/${encodeURIComponent(clientId)}/statement-reviews/${encodeURIComponent(period)}`
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    void localQuickBooksGet(`${path}/history`, controller.signal).then((value) => {
      if (!value || typeof value !== 'object' || !('history' in value) || !Array.isArray(value.history) || !value.history.every(isStatementEvent)) {
        throw new Error('Review history is invalid.')
      }
      if (active) setHistory(value.history)
    }).catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'Review history could not be loaded.') })
    return () => { active = false; controller.abort() }
  }, [path, reload])
  const verify = async () => {
    setBusy(true); setError(''); setReview(null)
    try {
      const value = await localQuickBooksGet(path)
      if (!value || typeof value !== 'object' || !('state' in value) || (value.state !== 'open' && value.state !== 'current' && value.state !== 'stale')
        || !('history' in value) || !Array.isArray(value.history) || !value.history.every(isStatementEvent)
        || !('evidence' in value) || !isStatementEvidence(value.evidence) || value.evidence.period !== period) {
        throw new Error('Review evidence is invalid.')
      }
      setHistory(value.history)
      setReview({ state: value.state, history: value.history, evidence: value.evidence })
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Review evidence is unavailable.') }
    finally { setBusy(false) }
  }
  const submit = async (action: 'sign' | 'reopen') => {
    if (!history || busy) return
    setBusy(true); setError('')
    const version = history[0]?.version ?? 0
    const payload = action === 'sign' ? { fingerprint: review?.evidence.fingerprint, version, note } : { version, reason }
    try {
      const response = await apiFetch(`${path}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      const value: unknown = await response.json()
      if (!response.ok) throw new Error(value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' ? value.error : 'The review could not be saved.')
      if (!value || typeof value !== 'object' || !('version' in value) || value.version !== version + 1) throw new Error('The review save could not be confirmed. Reload history.')
      setReview(null); setHistory(null); setNote(''); setReason(''); setReload((current) => current + 1)
    } catch (failure) {
      setReview(null)
      setError(failure instanceof Error ? failure.message : 'The review could not be saved.')
    } finally { setBusy(false) }
  }
  return <section><h3>Financial statement review sign-off</h3>
    <p>This signs off only the financial statement review, not the month-end close. The server checks both reports and the supported source records twice; QuickBooks does not provide an atomic snapshot.</p>
    {error && <p role="alert">Review unavailable: {error}</p>}
    {!history && !error && <p role="status">Loading review history...</p>}
    {history && <>
      <p>Review status: {review ? review.state === 'current' ? 'Current at last check' : review.state === 'stale' ? 'Stale; source records changed' : 'Open'
        : history[0]?.action === 'signed' ? 'Recorded; currentness not checked' : 'Open; evidence not checked'}</p>
      <button type="button" disabled={busy} onClick={() => void verify()}>{busy ? 'Checking...' : 'Verify review evidence'}</button>
      {review && <><p>Evidence: net income {localMoney(review.evidence.netIncomeCents / 100, 'USD')}; total assets {localMoney(review.evidence.totalAssetsCents / 100, 'USD')}.</p>
        <p>Source records checked: {Object.entries(review.evidence.sourceCounts).map(([entity, count]) => `${entity}: ${count}`).join(', ')}.</p>
        {review.state === 'open' && <><label>Review note <input value={note} maxLength={1000} onChange={(event) => setNote(event.target.value)} /></label>
          <button type="button" disabled={busy} onClick={() => void submit('sign')}>Sign financial statement review</button></>}
      </>}
      {history[0]?.action === 'signed' && <><label>Reason for reopening <input value={reason} maxLength={1000} onChange={(event) => setReason(event.target.value)} /></label>
        <button type="button" disabled={busy || reason.trim().length < 5} onClick={() => void submit('reopen')}>Reopen statement review</button></>}
      <h4>Review history</h4>
      {history.length === 0 ? <p>No statement reviews recorded.</p> : <ol>{history.map((event) =>
        <li key={event.version}>{event.action === 'signed' ? 'Signed' : 'Reopened'} by reviewer {event.actorId} on {event.recordedAt}{event.note ? ` — ${event.note}` : ''}.
          Evidence: net income {localMoney(event.evidence.netIncomeCents / 100, 'USD')}; total assets {localMoney(event.evidence.totalAssetsCents / 100, 'USD')};
          source counts {Object.entries(event.evidence.sourceCounts).map(([entity, count]) => `${entity}: ${count}`).join(', ')}.
          <details><summary>Recorded supporting checks</summary><ul>{event.evidence.checks.map((check, index) =>
            <li key={index}>{check.report}: {check.label} — {check.detail}</li>)}</ul></details></li>)}</ol>}
    </>}
  </section>
}

function MonthEnd({ clientId }: { clientId: string }) {
  const [period, setPeriod] = useState(localIsoDate(new Date()).slice(0, 7))
  const [reports, setReports] = useState<{ key: string; profit: QbReportJson; balance: QbReportJson } | { key: string; error: string } | null>(null)
  const [retry, setRetry] = useState(0)
  const accounts = useRecords(clientId, 'Account')
  const purchases = useRecords(clientId, 'Purchase')
  const parsed = parsePeriodKey(period)
  const key = `${clientId}:${period}:${retry}`
  useEffect(() => {
    if (!parsed) return
    let active = true
    const controller = new AbortController()
    const start = `${period}-01`
    const end = periodEnd(parsed)
    const read = async (report: string) => {
      const value = await localQuickBooksGet(`/api/local-quickbooks/${encodeURIComponent(clientId)}/report?report=${report}&start=${start}&end=${end}`, controller.signal)
      if (!value || typeof value !== 'object' || !('Header' in value) || !('Columns' in value) || !('Rows' in value)) throw new Error('QuickBooks returned an invalid report.')
      return value as QbReportJson
    }
    void Promise.all([read('profit-loss'), read('balance-sheet')]).then(([profit, balance]) => {
      if (active) setReports({ key, profit, balance })
    }).catch((failure: unknown) => { if (active) setReports({ key, error: failure instanceof Error ? failure.message : 'Reports could not be loaded.' }) })
    return () => { active = false; controller.abort() }
  }, [clientId, period, key])
  if (!parsed) return <section className="panel"><label>Month <input type="month" value={period} onChange={(event) => setPeriod(event.target.value)} /></label><p role="alert">Choose a valid month.</p></section>
  const inputs = allUnavailable(period, 'Client-specific evidence is not available for this step.')
  let reportProblem = ''
  if (reports?.key === key && 'profit' in reports) {
    try {
      const range = { start: `${period}-01`, end: periodEnd(parsed) }
      const profit = parseLocalReport('profit-loss', 'Profit and Loss', reports.profit, range.start, range.end)
      const balance = parseLocalReport('balance-sheet', 'Balance Sheet', reports.balance, range.start, range.end)
      if (profit.meta?.currency !== 'USD' || balance.meta?.currency !== 'USD') {
        reportProblem = 'Month-end statement checks require both reports to specify USD; the report currency is unavailable or unsupported.'
      } else {
        inputs.statements = known(statementFacts(profit, balance, figureFrom(profit, /^net (income|profit)/), figureFrom(balance, /^total assets/)))
      }
    } catch { reportProblem = 'Report details could not be interpreted.' }
  } else if (reports?.key === key && 'error' in reports) reportProblem = reports.error
  const checklist = buildChecklist(inputs)
  const blocked = checklist.items.filter((item) => item.id !== 'approval' && item.status === 'Blocked').length
  const purchaseScope = purchases.data?.items.filter((item) => item.date >= `${period}-01` && item.date <= periodEnd(parsed)) ?? []
  const purchaseEvidence = !purchases.data || !purchases.data.complete || purchases.data.items.some((item) => !isValidIsoDate(item.date))
    || purchaseScope.some((item) => item.categoryStatus === 'unavailable') ? 'Unavailable'
    : purchaseScope.some((item) => item.categoryStatus === 'missing') ? 'Needs review' : 'Verified'
  const duplicateEvidence = !purchases.data || !purchases.data.complete || purchases.data.items.some((item) => !isValidIsoDate(item.date))
    || purchaseScope.some((item) => centsOf(item.amount) === null || !/^[A-Z]{3}$/.test(item.currency) || !item.counterparty.trim()) ? 'Unavailable'
    : purchaseReview(purchaseScope).some((entry) => entry.evidence.some((evidence) => evidence.startsWith('Same date'))) ? 'Needs review' : 'Verified'
  const statementEvidence = inputs.statements.available
    ? inputs.statements.value.failed.length || inputs.statements.value.unavailable.length ? 'Unavailable' : 'Verified'
    : 'Unavailable'
  const verifiedEvidence = [purchaseEvidence, duplicateEvidence, statementEvidence].filter((status) => status === 'Verified').length
  return <section className="panel"><label>Month <input type="month" value={period} onChange={(event) => setPeriod(event.target.value)} /></label>
    <p><strong>{checklist.completeCount} of 9 checks verified complete</strong> · {blocked} blocked or unavailable. This is not a closing approval or a complete progress percentage.</p>
    <h3>Automated evidence</h3>
    <p>{verifiedEvidence} of 3 limited evidence checks verified. These checks do not replace review or sign-off.</p>
    <ul><li>Purchase expense-line categories for this month: {purchaseEvidence}. Other transaction types are not checked.</li>
      <li>Purchase duplicate candidates for this month: {duplicateEvidence}. Matching date, amount, currency and counterparty is only an indicator; other transaction types are not checked.</li>
      <li>Financial report checks for this month: {statementEvidence}. This is not approval of the statements.</li></ul>
    <LoadNotice state={purchases} />
    <p>Saved reconciliation drafts are not completed reconciliations. Receipts and client requests are unavailable here; overall month closing remains disabled.</p>
    <LoadNotice state={accounts} />
    {reportProblem && <p role="alert">{reportProblem} <button type="button" className="text-button" onClick={() => setRetry((value) => value + 1)}>Retry reports</button></p>}
    {!reportProblem && reports?.key !== key && <p role="status">Loading financial reports...</p>}
    <ol>{checklist.items.map((item) => <li key={item.id}><strong>{item.title} — {item.status}</strong><p>{item.attention}</p></li>)}</ol>
    <StatementReview key={`${clientId}:${period}`} clientId={clientId} period={period} />
  </section>
}

export function LocalBookkeepingPage({ clientId, view }: { clientId: string; view: View }) {
  if (view === 'Dashboard') return <Dashboard clientId={clientId} />
  if (view === 'Transactions') return <Transactions clientId={clientId} />
  if (view === 'Reconcile') return <Reconcile clientId={clientId} />
  if (view === 'Receivables' || view === 'Payables') return <Documents clientId={clientId} entity={view === 'Receivables' ? 'Invoice' : 'Bill'} />
  if (view === 'Bookkeeping Review') return <Review clientId={clientId} />
  return <MonthEnd clientId={clientId} />
}
