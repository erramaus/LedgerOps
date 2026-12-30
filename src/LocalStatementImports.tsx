import { useEffect, useMemo, useRef, useState } from 'react'
import { formatCents, type AccountKind, type StatementLine } from '../shared/reconciliation'
import { parseCsv, suggestMapping, type CsvMapping } from '../shared/statementCsv'
import { MAX_STATEMENT_BYTES, validateStatementImport, type StatementImportInput } from '../shared/statementImport'
import { apiFetch } from './services/apiClient'
import { centsOf, loadLocalList, localQuickBooksGet, type LocalEntity, type LocalRecord } from './services/localQuickBooksData'

type ImportRecord = {
  id: string; periodStart: string; periodEnd: string; fileName: string; currency: string
  currencyVerified: boolean
  openingCents: string | null; closingCents: string | null; actorId: string; recordedAt: string
  contentId: string; confirmedOverlaps: string[]
  lines: StatementLine[]
}
type Candidate = { entity: LocalEntity; record: LocalRecord }
type MatchEvent = {
  importId: string; lineId: string; version: number; action: 'confirmed' | 'removed'; entity: string
  transactionId: string; reason: string; actorId: string; recordedAt: string
}
const entities: LocalEntity[] = ['Purchase', 'Deposit', 'Payment', 'Transfer', 'CreditCardPayment', 'BillPayment', 'SalesReceipt', 'RefundReceipt', 'JournalEntry']
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function isLine(value: unknown): value is StatementLine {
  return object(value) && typeof value.id === 'string' && typeof value.date === 'string' && typeof value.description === 'string'
    && typeof value.amountCents === 'number' && Number.isSafeInteger(value.amountCents) && value.amountCents > 0
    && (value.direction === 'increase' || value.direction === 'decrease')
}

function isImport(value: unknown): value is ImportRecord {
  return object(value) && typeof value.id === 'string' && typeof value.periodStart === 'string' && typeof value.periodEnd === 'string'
    && typeof value.fileName === 'string' && typeof value.currency === 'string'
    && typeof value.currencyVerified === 'boolean'
    && typeof value.contentId === 'string' && Array.isArray(value.confirmedOverlaps)
    && value.confirmedOverlaps.every((item: unknown) => typeof item === 'string')
    && (typeof value.openingCents === 'string' || value.openingCents === null)
    && (typeof value.closingCents === 'string' || value.closingCents === null)
    && typeof value.actorId === 'string' && typeof value.recordedAt === 'string'
    && Array.isArray(value.lines) && value.lines.every(isLine)
}

function isMatchEvent(value: unknown): value is MatchEvent {
  return object(value) && typeof value.importId === 'string' && typeof value.lineId === 'string'
    && typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version > 0
    && (value.action === 'confirmed' || value.action === 'removed') && typeof value.entity === 'string'
    && typeof value.transactionId === 'string' && typeof value.reason === 'string'
    && typeof value.actorId === 'string' && typeof value.recordedAt === 'string'
}

function money(cents: string | null, currency: string) {
  return cents === null ? 'Not provided' : `${currency} ${formatCents(Number(cents)).replace('$', '')}`
}

export function StatementImportEvidence({ clientId, accountId, period }: { clientId: string; accountId: string; period?: { start: string; end: string } }) {
  const [history, setHistory] = useState<ImportRecord[] | null>(null)
  const [reviewHistory, setReviewHistory] = useState<MatchEvent[] | null>(null)
  const [error, setError] = useState('')
  const path = `/api/local-quickbooks/${encodeURIComponent(clientId)}/statement-imports/${encodeURIComponent(accountId)}`
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setHistory(null); setReviewHistory(null); setError('')
    void localQuickBooksGet(path, controller.signal).then((value) => {
      if (!object(value) || !Array.isArray(value.imports) || !value.imports.every(isImport)
        || !Array.isArray(value.matches) || !value.matches.every(isMatchEvent)) throw new Error('Statement history is invalid.')
      if (active) { setHistory(value.imports); setReviewHistory(value.matches) }
    }).catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'Statement history is unavailable.') })
    return () => { active = false; controller.abort() }
  }, [path])
  const items = history?.filter((item) => !period || (item.periodStart <= period.end && item.periodEnd >= period.start))
  return <div><h4>Imported statement evidence</h4>
    {error ? <p role="alert">{error}</p> : !items ? <p role="status">Loading statement evidence...</p>
      : items.length ? <ul>{items.map((item) => {
        const latest = new Map<string, MatchEvent>()
        for (const event of reviewHistory ?? []) {
          if (event.importId !== item.id) continue
          const previous = latest.get(event.lineId)
          if (!previous || previous.version < event.version) latest.set(event.lineId, event)
        }
        const confirmed = [...latest.values()].filter((event) => event.action === 'confirmed').length
        return <li key={item.id}><details><summary>{item.periodStart} to {item.periodEnd} · {item.fileName} · {item.lines.length} lines · {confirmed} recorded manual matches</summary>
          <p>Imported by {item.actorId} at {item.recordedAt}. Recorded matches are not reverified and do not clear transactions. Overlapping statements can include dates outside this review period.</p>
          <p>Opening: {money(item.openingCents, item.currency)} · Closing: {money(item.closingCents, item.currency)}</p>
          <ul>{item.lines.map((line) => {
            const event = latest.get(line.id)
            return <li key={line.id}>{line.date} · {line.description} · {line.direction} {money(String(line.amountCents), item.currency)} · {event?.action === 'confirmed'
              ? `Previously matched to ${event.entity} ${event.transactionId}; currentness unverified` : 'Unmatched; review required'}</li>
          })}</ul>
        </details></li>
      })}</ul>
        : <p>No imported statement evidence for this {period ? 'period' : 'account'}.</p>}
  </div>
}

export function LocalStatementImports({ clientId, accountId, accountKind, accountCurrency, onDirty, onSaving }: {
  clientId: string; accountId: string; accountKind: AccountKind; accountCurrency: string
  onDirty: (value: boolean) => void; onSaving: (value: boolean) => void
}) {
  const [file, setFile] = useState<{ name: string; text: string; rows: string[][] } | null>(null)
  const [mapping, setMapping] = useState<CsvMapping | null>(null)
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [currency, setCurrency] = useState(accountCurrency)
  const [opening, setOpening] = useState('')
  const [closing, setClosing] = useState('')
  const [history, setHistory] = useState<ImportRecord[] | null>(null)
  const [reviewHistory, setReviewHistory] = useState<MatchEvent[] | null>(null)
  const [selected, setSelected] = useState<ImportRecord | null>(null)
  const [matches, setMatches] = useState<Map<string, Candidate[]> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [reload, setReload] = useState(0)
  const requests = useRef<AbortController | null>(null)
  const path = `/api/local-quickbooks/${encodeURIComponent(clientId)}/statement-imports/${encodeURIComponent(accountId)}`
  useEffect(() => {
    const controller = new AbortController()
    requests.current = controller
    return () => { controller.abort(); if (requests.current === controller) requests.current = null }
  }, [path])
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setHistory(null); setReviewHistory(null); setError('')
    void localQuickBooksGet(path, controller.signal).then((value) => {
      if (!object(value) || !Array.isArray(value.imports) || !value.imports.every(isImport)
        || !Array.isArray(value.matches) || !value.matches.every(isMatchEvent)) throw new Error('Statement history is invalid.')
      if (active) { setHistory(value.imports); setReviewHistory(value.matches) }
    }).catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'Statement history is unavailable.') })
    return () => { active = false; controller.abort() }
  }, [path, reload])
  const input: StatementImportInput | null = file && mapping ? {
    csv: file.text, fileName: file.name, periodStart: start, periodEnd: end, currency,
    openingBalance: opening, closingBalance: closing, mapping,
  } : null
  const preview = useMemo(() => {
    if (!input) return null
    try { return { value: validateStatementImport(input), error: '' } }
    catch (failure) { return { value: null, error: failure instanceof Error ? failure.message : 'Invalid statement.' } }
  }, [input?.csv, input?.fileName, input?.periodStart, input?.periodEnd, input?.currency, input?.openingBalance, input?.closingBalance, mapping])
  const columns = file?.rows[0] ?? []
  const changeMapping = (key: 'date' | 'description' | 'amount' | 'debit' | 'credit', value: string) => {
    if (!mapping) return
    setMapping({ ...mapping, [key]: value === '' ? undefined : Number(value) }); onDirty(true)
  }
  const column = (label: string, key: 'date' | 'description' | 'amount' | 'debit' | 'credit', optional = false) => <label>{label}
    <select value={mapping?.[key] ?? ''} onChange={(event) => changeMapping(key, event.target.value)}>
      {optional && <option value="">None</option>}{columns.map((name, index) => <option value={index} key={index}>{mapping?.hasHeader ? name || `Column ${index + 1}` : `Column ${index + 1}`}</option>)}
    </select></label>
  const readFile = async (item?: File) => {
    if (!item) return
    setError(''); setMessage(''); setFile(null); setMapping(null)
    try {
      if (item.size > MAX_STATEMENT_BYTES) throw new Error('The CSV exceeds the 64,000-byte import limit.')
      const text = await item.text()
      const rows = parseCsv(text)
      if (!rows.length) throw new Error('The CSV is empty.')
      setFile({ name: item.name, text, rows }); setMapping(suggestMapping(rows[0], accountKind)); onDirty(true)
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The CSV could not be read.') }
  }
  const post = async (url: string, body: unknown, signal: AbortSignal) => {
    const response = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })
    const result: unknown = await response.json()
    if (!response.ok) throw new Error(object(result) && typeof result.error === 'string' ? result.error : 'The statement request failed.')
    return result
  }
  const save = async () => {
    if (!input || !preview?.value || busy) return
    const signal = requests.current?.signal
    if (!signal || signal.aborted) return
    setBusy(true); onSaving(true); setError(''); setMessage('')
    try {
      const result = await post(`${path}/preview`, { statement: input, confirmedOverlaps: [] }, signal)
      if (!object(result) || typeof result.accountCurrencyVerified !== 'boolean'
        || !Array.isArray(result.overlaps) || !result.overlaps.every((item: unknown) =>
        object(item) && typeof item.id === 'string' && typeof item.periodStart === 'string' && typeof item.periodEnd === 'string')) {
        throw new Error('The overlap check could not be verified.')
      }
      const overlapPeriods = result.overlaps.slice(0, 20).map((item) => `${item.periodStart} to ${item.periodEnd}`).join('\n')
      if (signal.aborted) return
      if (result.overlaps.length && !window.confirm(`This overlaps ${result.overlaps.length} existing statement(s):\n${overlapPeriods}${result.overlaps.length > 20 ? '\nAdditional overlaps omitted.' : ''}\nImport this separate statement anyway?`)) return
      if (!result.accountCurrencyVerified && !window.confirm(`QuickBooks did not supply the account currency. Confirm the statement is in ${currency}.`)) return
      const saved = await post(path, { statement: input, confirmedOverlaps: result.overlaps.map((item) => item.id),
        confirmedCurrencyUnverified: !result.accountCurrencyVerified }, signal)
      if (!object(saved) || typeof saved.id !== 'string') throw new Error('Import could not be confirmed. Reload history before retrying.')
      setFile(null); setMapping(null); onDirty(false); setReload((value) => value + 1)
      setMessage('Statement imported for review. No QuickBooks records were changed.')
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The import failed.') }
    finally { setBusy(false); onSaving(false) }
  }
  const findCandidates = async (item: ImportRecord) => {
    const signal = requests.current?.signal
    if (!signal || signal.aborted) return
    setBusy(true); onSaving(true); setError(''); setMatches(null)
    try {
      const byAmountAndDate = new Map<string, Candidate[]>()
      let total = 0
      for (const entity of entities) {
        const list = await loadLocalList(clientId, entity, signal)
        total += list.items.length
        if (total > 50000) throw new Error('QuickBooks matching exceeds the 50,000-record safety limit.')
        for (const record of list.items) {
          const amount = centsOf(record.amount)
          if (!record.accountIds.includes(accountId) || record.currency !== item.currency || amount === null) continue
          const key = `${record.date}:${Math.abs(amount)}`
          const candidates = byAmountAndDate.get(key) ?? []
          candidates.push({ entity, record })
          byAmountAndDate.set(key, candidates)
        }
      }
      const result = new Map<string, Candidate[]>()
      for (const line of item.lines) {
        result.set(line.id, byAmountAndDate.get(`${line.date}:${line.amountCents}`) ?? [])
      }
      setMatches(result)
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'QuickBooks candidates could not be loaded.') }
    finally { setBusy(false); onSaving(false) }
  }
  const reviewMatch = async (item: ImportRecord, line: StatementLine, current: MatchEvent | undefined, candidate?: Candidate) => {
    if (busy || !reviewHistory) return
    const signal = requests.current?.signal
    if (!signal || signal.aborted) return
    let reason = ''
    if (candidate) {
      if (!window.confirm('Confirm you reviewed this candidate, including its direction? This does not clear or reconcile it.')) return
    } else {
      const entered = window.prompt('Reason for removing this manual match:')
      if (!entered?.trim()) return
      reason = entered.trim()
    }
    setBusy(true); onSaving(true); setError(''); setMessage('')
    try {
      const result = await post(`${path}/match`, { importId: item.id, lineId: line.id, version: current?.version ?? 0,
        action: candidate ? 'confirmed' : 'removed', reason,
        ...(candidate ? { entity: candidate.entity, transactionId: candidate.record.id } : {}) }, signal)
      if (!object(result) || result.version !== (current?.version ?? 0) + 1) throw new Error('The review could not be confirmed. Reload history.')
      setReload((value) => value + 1)
      setMessage(candidate ? 'Manual match recorded; no transaction was cleared.' : 'Manual match removed; no transaction was changed.')
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The match review failed.') }
    finally { setBusy(false); onSaving(false) }
  }
  const edit = (setter: (value: string) => void, value: string) => { setter(value); onDirty(true) }
  return <section><h3>Import bank or card statement</h3>
    <p>Review only. This does not post transactions, change QuickBooks, or reconcile the account. CSV files are limited to 64,000 bytes.</p>
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    <fieldset disabled={busy}>
      <div className="local-qb-controls">
        <label>Statement period start <input type="date" value={start} onChange={(event) => edit(setStart, event.target.value)} /></label>
        <label>Statement period end <input type="date" value={end} onChange={(event) => edit(setEnd, event.target.value)} /></label>
        <label>Statement currency <input value={currency} maxLength={3} onChange={(event) => edit(setCurrency, event.target.value.toUpperCase())} /></label>
        <label>Opening balance (optional) <input value={opening} onChange={(event) => edit(setOpening, event.target.value)} /></label>
        <label>Closing balance (optional) <input value={closing} onChange={(event) => edit(setClosing, event.target.value)} /></label>
        <label>Statement CSV <input type="file" accept=".csv,text/csv" onChange={(event) => {
          const selectedFile = event.target.files?.[0]
          event.target.value = ''
          void readFile(selectedFile)
        }} /></label>
      </div>
      {file && mapping && <>
        <p>{file.name} · {file.rows.length} CSV rows. Confirm the date and balance-direction conventions before importing.</p>
        <div className="local-qb-controls">
          <label><input type="checkbox" checked={mapping.hasHeader} onChange={(event) => { setMapping({ ...mapping, hasHeader: event.target.checked }); onDirty(true) }} /> First row is a header</label>
          {column('Date column', 'date')}{column('Description column', 'description')}
          <label>Amount columns <select value={mapping.amount === undefined ? 'split' : 'single'} onChange={(event) => {
            setMapping(event.target.value === 'single' ? { ...mapping, amount: 0, debit: undefined, credit: undefined } : { ...mapping, amount: undefined, debit: 0, credit: undefined }); onDirty(true)
          }}><option value="single">Single signed amount</option><option value="split">Debit and credit</option></select></label>
          {mapping.amount === undefined ? <>{column('Debit column', 'debit', true)}{column('Credit column', 'credit', true)}
            <label>Debit means <select value={mapping.debitMeans} onChange={(event) => { setMapping({ ...mapping, debitMeans: event.target.value === 'increase' ? 'increase' : 'decrease' }); onDirty(true) }}>
              <option value="decrease">Balance decreases</option><option value="increase">Balance increases</option></select></label></>
            : <>{column('Amount column', 'amount')}<label>Positive means <select value={mapping.positiveMeans} onChange={(event) => {
              setMapping({ ...mapping, positiveMeans: event.target.value === 'increase' ? 'increase' : 'decrease' }); onDirty(true)
            }}><option value="increase">Balance increases</option><option value="decrease">Balance decreases</option></select></label></>}
          <label>Date format <select value={mapping.dateFormat} onChange={(event) => {
            const value = event.target.value
            if (value === 'auto' || value === 'MDY' || value === 'DMY') setMapping({ ...mapping, dateFormat: value })
            onDirty(true)
          }}><option value="auto">Detect (ambiguous dates blocked)</option><option value="MDY">Month/day/year</option><option value="DMY">Day/month/year</option></select></label>
        </div>
        {preview?.error ? <p role="alert">{preview.error}</p> : preview?.value && <>
          <p>Preview: {preview.value.lines.length} lines. {preview.value.balancesVerified ? 'Provided balances agree with the mapped activity.' : 'Both balances are required to verify the balance equation.'}</p>
          <div className="local-qb-table-wrap"><table className="local-qb-table"><thead><tr><th>Date</th><th>Description</th><th>Balance effect</th></tr></thead>
            <tbody>{preview.value.lines.map((line) => <tr key={line.id}><td>{line.date}</td><td>{line.description}</td><td>{line.direction} {money(String(line.amountCents), currency)}</td></tr>)}</tbody></table></div>
          <button type="button" onClick={() => void save()}>Check and import statement</button>
        </>}
      </>}
    </fieldset>
    <h4>Import history</h4>
    {!history ? error ? <button type="button" onClick={() => setReload((value) => value + 1)}>Retry statement history</button>
      : <p>Loading statement history...</p> : history.length === 0 ? <p>No statements imported for this account.</p>
      : <ul>{history.map((item) => <li key={item.id}>{item.periodStart} to {item.periodEnd} · {item.fileName} · {item.lines.length} lines · reviewer {item.actorId} · {item.recordedAt}{' '}
        <button type="button" disabled={busy} onClick={() => { setSelected(item); setMatches(null) }}>Review statement</button></li>)}</ul>}
    {selected && <div><h4>Statement review: {selected.fileName}</h4>
      <p>Opening: {money(selected.openingCents, selected.currency)} · Closing: {money(selected.closingCents, selected.currency)}</p>
      <p>Content identifier: {selected.contentId} · Confirmed overlapping imports: {selected.confirmedOverlaps.length}.</p>
      {!selected.currencyVerified && <p>Account currency was not provided by QuickBooks and was confirmed manually.</p>}
      <button type="button" disabled={busy} onClick={() => void findCandidates(selected)}>Find QuickBooks candidates</button>
      <p>Suggestions use the same date, absolute amount, currency, and account reference. QuickBooks reads are not atomic. Direction and unsupported or missing fields are not verified; every suggestion requires manual review. Missing candidates are not proof that no transaction exists.</p>
      <ul>{selected.lines.map((line) => {
        const candidates = matches?.get(line.id)
        const events = reviewHistory?.filter((event) => event.importId === selected.id && event.lineId === line.id) ?? []
        const latest = events.reduce<MatchEvent | undefined>((current, event) => !current || event.version > current.version ? event : current, undefined)
        return <li key={line.id}>{line.date} · {line.description} · {line.direction} {money(String(line.amountCents), selected.currency)} — {latest?.action === 'confirmed'
          ? 'Manually matched; currentness unverified' : !matches ? 'Unmatched; matching not run' : !candidates?.length ? 'No candidate; manual review required' : `${candidates.length} candidate(s); manual review required`}
          {latest?.action === 'confirmed' && <p>Manual match recorded: {latest.entity} {latest.transactionId}. Current QuickBooks data has not been reverified.{' '}
            <button type="button" disabled={busy || !reviewHistory} onClick={() => void reviewMatch(selected, line, latest)}>Remove match</button></p>}
          {candidates && candidates.length > 0 && <ul>{candidates.map((candidate) => <li key={`${candidate.entity}:${candidate.record.id}`}>
            {candidate.entity} · {candidate.record.name || candidate.record.counterparty || candidate.record.id} · {candidate.record.date}{' '}
            <button type="button" disabled={busy || !reviewHistory || latest?.action === 'confirmed'}
              onClick={() => void reviewMatch(selected, line, latest, candidate)}>Confirm candidate</button></li>)}</ul>}
          {events.length > 0 && <details><summary>Match audit history</summary><ul>{events.map((event) =>
            <li key={event.version}>Version {event.version} · {event.action} {event.entity} {event.transactionId} · {event.actorId} · {event.recordedAt}{event.reason && ` · ${event.reason}`}</li>)}</ul></details>}
        </li>
      })}</ul>
    </div>}
  </section>
}
