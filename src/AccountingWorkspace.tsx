import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { CompanyJournalEntry } from '../shared/companyLedger'
import { MAX_COMPANY_JOURNAL_TOTAL_CENTS, validJournalReference } from '../shared/companyLedger'
import { isValidIsoDate } from '../shared/period'
import { formatCents } from '../shared/reconciliation'
import { defaultJournalDate, journalReadiness, parseAmountCents, type JournalLineText } from './services/journalForm'
import { fictionalWorkspaceProvider, WorkspaceError, type AccountingWorkspaceProvider, type HistoryPage, type JournalAuditPage, type WorkspaceData } from './services/accountingWorkspaceProvider'
import { ChartOfAccounts } from './ChartOfAccounts'

type Form = { date: string; reference: string; memo: string; lines: JournalLineText[]; entry: CompanyJournalEntry | null }
const emptyLines = (): JournalLineText[] => [{ accountId: '', debit: '', credit: '', memo: '' }, { accountId: '', debit: '', credit: '', memo: '' }]
const amount = (cents: number) => cents ? `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}` : ''
const message = (error: unknown) => error instanceof WorkspaceError && error.code === 'FORBIDDEN'
  ? `Permission denied: ${error.message}` : error instanceof Error ? error.message : 'The accounting workspace is unavailable.'
const auditAction = (action: string) => ({
  'journal.draft': 'Draft created', 'journal.update': 'Draft edited', 'journal.delete': 'Draft deleted',
  'journal.validation': 'Draft validated', 'journal.validation_failed': 'Validation failed',
} as Record<string, string>)[action] ?? action

function snapshot(value: unknown, accounts: WorkspaceData['accounts']): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Not recorded'
  const data = value as Record<string, unknown>
  const parts: string[] = []
  for (const [key, label] of [['date', 'Date'], ['reference', 'Reference'], ['memo', 'Description']] as const) {
    if (key in data && (typeof data[key] === 'string' || data[key] === null)) parts.push(`${label}: ${data[key] || '(none)'}`)
  }
  if (Array.isArray(data.lines)) {
    const lines = data.lines.map((value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Line unavailable'
      const line = value as Record<string, unknown>
      const account = accounts.find((item) => item.id === line.accountId)?.name ?? 'Account unavailable'
      const debit = typeof line.debitCents === 'number' && Number.isSafeInteger(line.debitCents) ? formatCents(line.debitCents) : 'unavailable'
      const credit = typeof line.creditCents === 'number' && Number.isSafeInteger(line.creditCents) ? formatCents(line.creditCents) : 'unavailable'
      return `${account}: debit ${debit}, credit ${credit}${typeof line.memo === 'string' && line.memo ? `, ${line.memo}` : ''}`
    })
    parts.push(`Lines: ${lines.join('; ')}`)
  }
  return parts.join(' · ') || 'Not recorded'
}

export function AccountingWorkspace({ companyId, companyName, provider = fictionalWorkspaceProvider, mode = 'fictional' }: {
  companyId: string; companyName: string; provider?: AccountingWorkspaceProvider; mode?: 'fictional' | 'test-api' | 'local-api'
}) {
  const [data, setData] = useState<WorkspaceData | null>(null)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [form, setForm] = useState<Form | null>(null)
  const [deleting, setDeleting] = useState<CompanyJournalEntry | null>(null)
  const [reason, setReason] = useState('')
  const [section, setSection] = useState<'accounts' | 'periods' | 'drafts' | 'history'>('accounts')
  const [audit, setAudit] = useState<(JournalAuditPage & { query: string; companyId: string }) | null>(null)
  const [auditSearch, setAuditSearch] = useState('')
  const [auditLoading, setAuditLoading] = useState(false)
  const [auditError, setAuditError] = useState('')
  const auditRun = useRef(0)
  const [historySearch, setHistorySearch] = useState('')
  const [historyResults, setHistoryResults] = useState<(HistoryPage & { query: string }) | null>(null)
  const [historySearching, setHistorySearching] = useState(false)

  useEffect(() => {
    let active = true
    setData(null)
    setError('')
    provider.load(companyId).then((result) => { if (active) setData(result) }, (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [companyId, provider, revision])

  useEffect(() => {
    const run = ++auditRun.current
    if (section !== 'history' || mode === 'fictional' || !provider.audit) {
      setAudit(null); setAuditLoading(false); setAuditError('')
      return
    }
    const query = auditSearch.trim()
    setAudit(null)
    setAuditLoading(true)
    setAuditError('')
    const timer = setTimeout(() => {
      provider.audit!(companyId, undefined, query || undefined).then((page) => {
        if (auditRun.current === run) { setAudit({ ...page, query, companyId }); setAuditLoading(false) }
      }, (failure: unknown) => {
        if (auditRun.current === run) { setAuditError(message(failure)); setAuditLoading(false) }
      })
    }, query ? 250 : 0)
    return () => { clearTimeout(timer); auditRun.current++ }
  }, [auditSearch, companyId, mode, provider, revision, section])

  useEffect(() => {
    const query = historySearch.trim()
    if (section !== 'history' || !query) {
      setHistoryResults(null)
      setHistorySearching(false)
      return
    }
    let active = true
    setHistoryResults(null)
    setHistorySearching(true)
    setError('')
    const timer = setTimeout(() => {
      provider.history(companyId, undefined, query).then((page) => {
        if (active) { setHistoryResults({ ...page, query }); setHistorySearching(false) }
      }, (failure: unknown) => {
        if (active) { setError(message(failure)); setHistorySearching(false) }
      })
    }, 250)
    return () => { active = false; clearTimeout(timer) }
  }, [companyId, historySearch, provider, revision, section])

  const search = section === 'history' ? historySearch.trim() : ''
  const searchedPage = search && historyResults?.query === search ? historyResults : null
  const entries = search ? searchedPage?.entries ?? [] : data?.entries ?? []
  const nextCursor = search ? searchedPage?.nextCursor : data?.nextCursor
  const auditPage = audit?.query === auditSearch.trim() && audit.companyId === companyId ? audit : null
  const readiness = form ? journalReadiness(form.lines) : null
  const invalidAmounts = form?.lines.some((line) => Number.isNaN(parseAmountCents(line.debit)) || Number.isNaN(parseAmountCents(line.credit)))
  const selectedPeriod = data?.periods.find((period) => period.key === form?.date.slice(0, 7))
  const editable = selectedPeriod?.status === 'open' && form !== null
    && selectedPeriod.startDate <= form.date && form.date <= selectedPeriod.endDate
  const validate = () => {
    if (!form || !readiness || !data) return 'Start a journal draft first.'
    if (!isValidIsoDate(form.date)) return 'Choose a valid journal date.'
    if (!validJournalReference(form.reference)) return 'Use up to 50 letters, numbers, periods, underscores, slashes or hyphens for the reference, starting with a letter or number.'
    if (!form.memo.trim() || form.memo.length > 2000) return 'Enter a description of at most 2,000 characters.'
    if (!editable) return 'Choose a date in an open accounting period.'
    if (form.lines.length > 200 || form.lines.some((line) => (line.memo?.length ?? 0) > 1000)) return 'Use at most 200 lines and 1,000 characters per line description.'
    if (form.lines.some((line) => !data.accounts.some((account) => account.id === line.accountId && account.status === 'active'))) return 'Choose an active account for each line.'
    if (!readiness.ready) return readiness.reasons.join(' ')
    if (!Number.isSafeInteger(readiness.debitCents) || !Number.isSafeInteger(readiness.creditCents) || readiness.debitCents > MAX_COMPANY_JOURNAL_TOTAL_CENTS || readiness.creditCents > MAX_COMPANY_JOURNAL_TOTAL_CENTS) return 'Journal totals exceed the $1 billion limit.'
    return ''
  }
  const save = async (event: FormEvent) => {
    event.preventDefault()
    const problem = validate()
    if (problem || !form || !selectedPeriod) { setConflict(false); setError(problem || 'Choose an open period.'); return }
    const lines = form.lines.map((line) => ({ accountId: line.accountId, debitCents: parseAmountCents(line.debit), creditCents: parseAmountCents(line.credit), memo: line.memo ?? '' }))
    setBusy(true); setError(''); setConflict(false); setNotice('')
    try {
      if (form.entry) await provider.edit(companyId, form.entry.id, { expectedVersion: form.entry.version, date: form.date, expectedPeriodVersion: selectedPeriod.version, reference: form.reference || null, memo: form.memo, lines })
      else await provider.create(companyId, { date: form.date, reference: form.reference || null, memo: form.memo, expectedPeriodVersion: selectedPeriod.version, lines })
      setForm(null); setNotice(mode === 'fictional' ? 'Fictional draft saved. No journal was posted.' : 'Draft saved. No journal was posted.'); setRevision((value) => value + 1)
    } catch (failure) { setConflict(failure instanceof WorkspaceError && failure.code === 'CONFLICT'); setError(message(failure)) }
    finally { setBusy(false) }
  }
  const remove = async () => {
    if (!deleting) return
    if (!reason.trim()) { setConflict(false); setError('Enter a reason for deleting this draft.'); return }
    setBusy(true); setError(''); setConflict(false); setNotice('')
    try {
      await provider.remove(companyId, deleting.id, deleting.version, reason)
      setDeleting(null); setReason(''); setNotice(mode === 'fictional' ? 'Fictional draft deleted.' : 'Draft deleted.'); setRevision((value) => value + 1)
    } catch (failure) { setConflict(failure instanceof WorkspaceError && failure.code === 'CONFLICT'); setError(message(failure)) }
    finally { setBusy(false) }
  }
  const edit = (entry: CompanyJournalEntry) => {
    setError(''); setNotice('')
    setForm({ date: entry.date, reference: entry.reference ?? '', memo: entry.memo, entry, lines: entry.lines.map((line) => ({ accountId: line.accountId, debit: amount(line.debitCents), credit: amount(line.creditCents), memo: line.memo })) })
  }
  const changeLine = (index: number, patch: Partial<JournalLineText>) => setForm((current) => current && ({ ...current, lines: current.lines.map((line, position) => position === index ? { ...line, ...patch } : line) }))
  const loadMore = async () => {
    if (!nextCursor) return
    setBusy(true); setError('')
    try {
      const page = await provider.history(companyId, nextCursor, search || undefined)
      if (search) {
        setHistoryResults((current) => current?.query === search
          ? { ...current, entries: [...current.entries, ...page.entries], nextCursor: page.nextCursor } : current)
      } else {
        setData((current) => current && ({ ...current, entries: [...current.entries, ...page.entries], nextCursor: page.nextCursor }))
      }
    } catch (failure) { setError(message(failure)) } finally { setBusy(false) }
  }
  const loadMoreAudit = async () => {
    if (!provider.audit || !auditPage?.nextCursor || auditLoading) return
    const run = auditRun.current
    setAuditLoading(true); setAuditError('')
    try {
      const page = await provider.audit(companyId, auditPage.nextCursor, auditPage.query || undefined)
      if (auditRun.current === run) setAudit((current) => current && ({ ...current, events: [...current.events, ...page.events], nextCursor: page.nextCursor }))
    } catch (failure) { if (auditRun.current === run) setAuditError(message(failure)) }
    finally { if (auditRun.current === run) setAuditLoading(false) }
  }
  const validateSaved = async (entry: CompanyJournalEntry) => {
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await provider.validate(companyId, entry.id)
      setNotice(`Draft version ${result.version} passed server validation. No journal was posted.`)
    } catch (failure) { setConflict(failure instanceof WorkspaceError && failure.code === 'CONFLICT'); setError(message(failure)) }
    finally { setBusy(false) }
  }

  return <section className="accounting-workspace">
    <div className="data-state-message"><strong>Development preview · Fictional data only</strong><p>{mode === 'fictional' ? 'Separate from Demo Data and QuickBooks. Changes are temporary and disappear when this page reloads.' : mode === 'local-api' ? 'Connected local PostgreSQL. Fictional data only.' : 'Connected test API. Only disposable database fixtures are permitted.'} Posting is disabled.</p><p>Company: <strong>{companyName}</strong></p></div>
    <div className="accounting-tabs" role="tablist" aria-label="Accounting workspace sections">
      {(['accounts', 'periods', 'drafts', 'history'] as const).map((item) => <button key={item} type="button" role="tab" aria-selected={section === item} className={section === item ? 'primary-button' : 'secondary-button'} onClick={() => { setSection(item); setForm(null); setDeleting(null); setError(''); setNotice('') }}>{({ accounts: 'Accounts', periods: 'Accounting Periods', drafts: 'Journal Drafts', history: 'Journal History' })[item]}</button>)}
    </div>
    {error && <div role="alert" className="data-state-message error">{error} {conflict && <button className="text-button" onClick={() => { setForm(null); setDeleting(null); setConflict(false); setRevision((value) => value + 1) }}>Discard edits and reload workspace</button>}</div>}
    {notice && <p role="status">{notice}</p>}
    {!data && !error && <p role="status">Loading accounting workspace…</p>}
    {!data && error && <button className="secondary-button" onClick={() => setRevision((value) => value + 1)}>Try again</button>}
    {data && section === 'accounts' && <ChartOfAccounts companyId={companyId} accounts={data.accounts} provider={provider} mode={mode} revision={revision} onChanged={(notice) => { setNotice(notice); setRevision((value) => value + 1) }} />}
    {data && section === 'periods' && <section className="panel accounting-panel"><h2>Accounting periods</h2><p>Only open periods allow journal draft changes. Closing and reopening are unavailable in this preview.</p>{data.periods.length ? <div className="accounting-table"><table><thead><tr><th>Period</th><th>Dates</th><th>Status</th><th>Drafts</th></tr></thead><tbody>{data.periods.map((period) => <tr key={period.key}><td>{period.key}</td><td>{period.startDate} – {period.endDate}</td><td>{period.status}</td><td>{period.status === 'open' ? 'Editable' : 'Cannot edit'}</td></tr>)}</tbody></table></div> : <p>No accounting periods are available.</p>}</section>}
    {data && (section === 'drafts' || section === 'history') && <section className="panel accounting-panel">
      <h2>{section === 'drafts' ? 'Journal drafts' : 'Journal history'}</h2>
      {section === 'drafts' && !form && <button className="primary-button" onClick={() => { setForm({ date: defaultJournalDate(data.periods), reference: '', memo: '', lines: emptyLines(), entry: null }); setError(''); setNotice('') }}>New journal draft</button>}
      {section === 'history' && <label>Search journal history<input value={historySearch} maxLength={200} placeholder="Reference, description or date" onChange={(event) => { setHistorySearch(event.target.value); setError('') }} /></label>}
      {section === 'history' && search && (historySearching || (!searchedPage && !error)) && <p role="status">Searching journal history...</p>}
      {!entries.length && !form && !historySearching && (!search || searchedPage) && <p>{search ? 'No journal entries match this search.' : 'No journal entries for this company yet.'}</p>}
      {entries.filter((entry) => section === 'history' || entry.status === 'draft').map((entry) => {
        const period = data.periods.find((item) => item.key === entry.periodKey)
        return <article className="accounting-entry" key={entry.id}><strong>{entry.memo}</strong><p>{entry.reference ? `${entry.reference} · ` : ''}{entry.date} · {entry.status} · Version {entry.version} · {formatCents(entry.lines.reduce((sum, line) => sum + line.debitCents, 0))}</p>
          {section === 'history' ? <ul>{entry.lines.map((line) => <li key={line.id}>{data.accounts.find((account) => account.id === line.accountId)?.name ?? 'Account unavailable'}: Debit {formatCents(line.debitCents)} / Credit {formatCents(line.creditCents)}{line.memo ? ` · ${line.memo}` : ''}</li>)}</ul> : <div className="accounting-actions"><button className="secondary-button" disabled={busy || period?.status !== 'open'} onClick={() => edit(entry)}>Edit draft</button><button className="secondary-button" disabled={busy} onClick={() => validateSaved(entry)}>Validate draft</button><button className="secondary-button danger-text" disabled={busy || period?.status !== 'open'} onClick={() => { setDeleting(entry); setReason(''); setError('') }}>Delete draft</button>{period?.status !== 'open' && <span>Period is not open; this draft cannot be edited.</span>}</div>}
        </article>
      })}
      {nextCursor && <button className="secondary-button" disabled={busy} onClick={loadMore}>Load more entries</button>}
      {section === 'history' && mode !== 'fictional' && provider.audit && <section aria-label="Journal audit history">
        <h3>Journal audit history</h3>
        <p>Newest events first, including deleted drafts. Search covers all journal audit records.</p>
        <label>Search journal audit history<input value={auditSearch} maxLength={200} placeholder="Reference, description, action or user" onChange={(event) => setAuditSearch(event.target.value)} /></label>
        {auditLoading && <p role="status">Loading journal audit history...</p>}
        {auditError && <div role="alert">{auditError} {!auditPage && <button className="text-button" onClick={() => setRevision((value) => value + 1)}>Retry audit history</button>}</div>}
        {auditPage && (auditPage.events.length ? <ul>{auditPage.events.map((event) => {
          const hasSnapshots = 'previous' in event.details || 'current' in event.details
          return <li key={`${event.source}:${event.id}`}>
            <dl className="accounting-audit-event">
              <div><dt>Date and time</dt><dd><time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleString()}</time></dd></div>
              <div><dt>Action</dt><dd>{auditAction(event.action)} · Version {event.resultingVersion}</dd></div>
              <div><dt>Performed by</dt><dd>{event.actorName ?? 'Unknown user'} (ID: {event.actorId})</dd></div>
              <div><dt>Journal reference</dt><dd>{event.reference ?? 'Not recorded'}</dd></div>
              <div><dt>Description</dt><dd>{event.memo ?? 'Not recorded'}</dd></div>
              <div><dt>Change details</dt><dd><details><summary>View change details</summary>
                {hasSnapshots
                  ? <>
                    {'previous' in event.details && <p>Previous: {snapshot(event.details.previous, data.accounts)}</p>}
                    {'current' in event.details && <p>Updated: {snapshot(event.details.current, data.accounts)}</p>}
                  </>
                  : <p>Recorded values: {snapshot(event.details, data.accounts)}</p>}
                {event.reason && <p>Reason: {event.reason}</p>}
              </details></dd></div>
            </dl>
          </li>
        })}</ul> : <p>{auditSearch.trim() ? 'No audit events match this search.' : 'No journal audit events yet.'}</p>)}
        {auditPage?.nextCursor ? <button className="secondary-button" disabled={auditLoading} onClick={loadMoreAudit}>Load more audit events</button>
          : auditPage && auditPage.events.length > 0 && <p>End of audit history.</p>}
      </section>}
      {deleting && <div className="data-state-message" role="group" aria-label="Confirm draft deletion"><strong>Delete “{deleting.memo}”?</strong><p>{mode === 'fictional' ? 'This removes the draft from the fictional workspace.' : 'This soft-deletes the draft in the test ledger.'}</p><label>Reason for deletion<input value={reason} maxLength={2000} onChange={(event) => setReason(event.target.value)} /></label><div className="accounting-actions"><button className="primary-button danger-text" disabled={busy} onClick={remove}>Confirm delete</button><button className="secondary-button" disabled={busy} onClick={() => setDeleting(null)}>Cancel</button></div></div>}
      {form && <form className="accounting-form" onSubmit={save}>
        <h3>{form.entry ? 'Edit journal draft' : 'New journal draft'}</h3>
        <label>Journal reference (optional)<input value={form.reference} maxLength={50} placeholder="JE-0001" disabled={busy} onChange={(event) => setForm({ ...form, reference: event.target.value })} /></label>
        <label>Date<input type="date" value={form.date} disabled={busy} onChange={(event) => setForm({ ...form, date: event.target.value })} /></label>
        <label>Description<input value={form.memo} maxLength={2000} disabled={busy} onChange={(event) => setForm({ ...form, memo: event.target.value })} /></label>
        {!editable && <p role="status">Drafts cannot be saved in a closed, locked, or unavailable period.</p>}
        {form.lines.map((line, index) => <fieldset className="accounting-line" key={index} disabled={busy}><legend>Line {index + 1}</legend>
          <label>Account<select value={line.accountId} onChange={(event) => changeLine(index, { accountId: event.target.value })}><option value="">Choose account</option>{data.accounts.filter((account) => account.status === 'active').map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}</select></label>
          <label>Debit<input inputMode="decimal" value={line.debit} onChange={(event) => changeLine(index, { debit: event.target.value })} /></label>
          <label>Credit<input inputMode="decimal" value={line.credit} onChange={(event) => changeLine(index, { credit: event.target.value })} /></label>
          <label>Line description<input value={line.memo ?? ''} maxLength={1000} onChange={(event) => changeLine(index, { memo: event.target.value })} /></label>
          {form.lines.length > 2 && <button type="button" className="text-button danger-text" onClick={() => setForm({ ...form, lines: form.lines.filter((_, position) => position !== index) })}>Remove line {index + 1}</button>}
        </fieldset>)}
        <button type="button" className="secondary-button" disabled={busy || form.lines.length >= 200} onClick={() => setForm({ ...form, lines: [...form.lines, { accountId: '', debit: '', credit: '', memo: '' }] })}>Add line</button>
        {readiness && <div aria-live="polite">{invalidAmounts ? <p>Totals and difference are unavailable until all amounts are valid.</p> : <><p>Total debits: {formatCents(readiness.debitCents)} · Total credits: {formatCents(readiness.creditCents)}</p><p>Difference: {formatCents(Math.abs(readiness.differenceCents))}{readiness.differenceCents > 0 ? ' (debits exceed credits)' : readiness.differenceCents < 0 ? ' (credits exceed debits)' : ''}</p></>}<p>{readiness.ready ? 'Debits and credits balance.' : readiness.reasons.join(' ')}</p></div>}
        <div className="accounting-actions"><button type="submit" className="primary-button" disabled={busy}>Save draft</button><button type="button" className="secondary-button" disabled={busy} onClick={() => { setForm(null); setError('') }}>Cancel</button></div>
      </form>}
    </section>}
  </section>
}
