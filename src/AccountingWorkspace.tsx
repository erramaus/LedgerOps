import { useEffect, useState, type FormEvent } from 'react'
import type { CompanyJournalEntry } from '../shared/companyLedger'
import { MAX_COMPANY_JOURNAL_TOTAL_CENTS } from '../shared/companyLedger'
import { isValidIsoDate } from '../shared/period'
import { formatCents } from '../shared/reconciliation'
import { journalReadiness, parseAmountCents, type JournalLineText } from './services/journalForm'
import { fictionalWorkspaceProvider, WorkspaceError, type AccountingWorkspaceProvider, type JournalAuditEvent, type WorkspaceData } from './services/accountingWorkspaceProvider'

type Form = { date: string; memo: string; lines: JournalLineText[]; entry: CompanyJournalEntry | null }
const emptyLines = (): JournalLineText[] => [{ accountId: '', debit: '', credit: '', memo: '' }, { accountId: '', debit: '', credit: '', memo: '' }]
const amount = (cents: number) => cents ? (cents / 100).toFixed(2) : ''
const message = (error: unknown) => error instanceof WorkspaceError && error.code === 'FORBIDDEN'
  ? `Permission denied: ${error.message}` : error instanceof Error ? error.message : 'The accounting workspace is unavailable.'

export function AccountingWorkspace({ companyId, companyName, provider = fictionalWorkspaceProvider, mode = 'fictional' }: {
  companyId: string; companyName: string; provider?: AccountingWorkspaceProvider; mode?: 'fictional' | 'test-api' | 'local-api'
}) {
  const [data, setData] = useState<WorkspaceData | null>(null)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [search, setSearch] = useState('')
  const [accountType, setAccountType] = useState('all')
  const [status, setStatus] = useState('all')
  const [form, setForm] = useState<Form | null>(null)
  const [deleting, setDeleting] = useState<CompanyJournalEntry | null>(null)
  const [reason, setReason] = useState('')
  const [section, setSection] = useState<'accounts' | 'periods' | 'drafts' | 'history'>('accounts')
  const [audit, setAudit] = useState<JournalAuditEvent[] | null>(null)

  useEffect(() => {
    let active = true
    setData(null)
    setError('')
    provider.load(companyId).then((result) => { if (active) setData(result) }, (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [companyId, provider, revision])

  useEffect(() => {
    if (section !== 'history' || mode !== 'local-api' || !provider.audit) return
    let active = true
    setAudit(null)
    provider.audit(companyId).then((events) => { if (active) setAudit(events) }, (failure: unknown) => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [companyId, mode, provider, revision, section])

  const readiness = form ? journalReadiness(form.lines) : null
  const selectedPeriod = data?.periods.find((period) => period.key === form?.date.slice(0, 7))
  const editable = selectedPeriod?.status === 'open'
  const validate = () => {
    if (!form || !readiness || !data) return 'Start a journal draft first.'
    if (!isValidIsoDate(form.date)) return 'Choose a valid journal date.'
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
      if (form.entry) await provider.edit(companyId, form.entry.id, { expectedVersion: form.entry.version, memo: form.memo, lines })
      else await provider.create(companyId, { date: form.date, memo: form.memo, expectedPeriodVersion: selectedPeriod.version, lines })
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
    setForm({ date: entry.date, memo: entry.memo, entry, lines: entry.lines.map((line) => ({ accountId: line.accountId, debit: amount(line.debitCents), credit: amount(line.creditCents), memo: line.memo })) })
  }
  const changeLine = (index: number, patch: Partial<JournalLineText>) => setForm((current) => current && ({ ...current, lines: current.lines.map((line, position) => position === index ? { ...line, ...patch } : line) }))
  const loadMore = async () => {
    if (!data?.nextCursor) return
    setBusy(true); setError('')
    try {
      const page = await provider.history(companyId, data.nextCursor)
      setData((current) => current && ({ ...current, entries: [...current.entries, ...page.entries], nextCursor: page.nextCursor }))
    } catch (failure) { setError(message(failure)) } finally { setBusy(false) }
  }
  const validateSaved = async (entry: CompanyJournalEntry) => {
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await provider.validate(companyId, entry.id)
      setNotice(`Draft version ${result.version} passed server validation. No journal was posted.`)
    } catch (failure) { setConflict(failure instanceof WorkspaceError && failure.code === 'CONFLICT'); setError(message(failure)) }
    finally { setBusy(false) }
  }
  const filtered = data?.accounts.filter((account) => `${account.code} ${account.name}`.toLowerCase().includes(search.toLowerCase()) && (accountType === 'all' || account.accountClass === accountType) && (status === 'all' || account.status === status)) ?? []

  return <section className="accounting-workspace">
    <div className="data-state-message"><strong>Development preview · Fictional data only</strong><p>{mode === 'fictional' ? 'Separate from Demo Data and QuickBooks. Changes are temporary and disappear when this page reloads.' : mode === 'local-api' ? 'Connected local PostgreSQL. Fictional data only.' : 'Connected test API. Only disposable database fixtures are permitted.'} Posting is disabled.</p><p>Company: <strong>{companyName}</strong></p></div>
    <div className="accounting-tabs" role="tablist" aria-label="Accounting workspace sections">
      {(['accounts', 'periods', 'drafts', 'history'] as const).map((item) => <button key={item} type="button" role="tab" aria-selected={section === item} className={section === item ? 'primary-button' : 'secondary-button'} onClick={() => { setSection(item); setForm(null); setDeleting(null); setError(''); setNotice('') }}>{({ accounts: 'Accounts', periods: 'Accounting Periods', drafts: 'Journal Drafts', history: 'Journal History' })[item]}</button>)}
    </div>
    {error && <div role="alert" className="data-state-message error">{error} {conflict && <button className="text-button" onClick={() => { setForm(null); setDeleting(null); setConflict(false); setRevision((value) => value + 1) }}>Discard edits and reload workspace</button>}</div>}
    {notice && <p role="status">{notice}</p>}
    {!data && !error && <p role="status">Loading accounting workspace…</p>}
    {!data && error && <button className="secondary-button" onClick={() => setRevision((value) => value + 1)}>Try again</button>}
    {data && section === 'accounts' && <section className="panel accounting-panel">
      <h2>Chart of accounts</h2>
      <div className="accounting-filters">
        <label>Search accounts<input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Number or name" /></label>
        <label>Account type<select value={accountType} onChange={(event) => setAccountType(event.target.value)}><option value="all">All types</option>{[...new Set(data.accounts.map((account) => account.accountClass))].map((type) => <option key={type} value={type}>{type.replaceAll('_', ' ')}</option>)}</select></label>
        <label>Status<select value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">All statuses</option><option value="active">Active</option><option value="inactive">Inactive</option></select></label>
      </div>
      {filtered.length ? <div className="accounting-table"><table><thead><tr><th>Number</th><th>Name</th><th>Type</th><th>Status</th></tr></thead><tbody>{filtered.map((account) => <tr key={account.id}><td>{account.code}</td><td>{account.name}</td><td>{account.accountClass.replaceAll('_', ' ')}</td><td>{account.status}</td></tr>)}</tbody></table></div> : <p>No accounts match these filters.</p>}
    </section>}
    {data && section === 'periods' && <section className="panel accounting-panel"><h2>Accounting periods</h2><p>Only open periods allow journal draft changes. Closing and reopening are unavailable in this preview.</p>{data.periods.length ? <div className="accounting-table"><table><thead><tr><th>Period</th><th>Dates</th><th>Status</th><th>Drafts</th></tr></thead><tbody>{data.periods.map((period) => <tr key={period.key}><td>{period.key}</td><td>{period.startDate} – {period.endDate}</td><td>{period.status}</td><td>{period.status === 'open' ? 'Editable' : 'Cannot edit'}</td></tr>)}</tbody></table></div> : <p>No accounting periods are available.</p>}</section>}
    {data && (section === 'drafts' || section === 'history') && <section className="panel accounting-panel">
      <h2>{section === 'drafts' ? 'Journal drafts' : 'Journal history'}</h2>
      {section === 'drafts' && !form && <button className="primary-button" onClick={() => { setForm({ date: data.periods.find((period) => period.status === 'open')?.startDate ?? '', memo: '', lines: emptyLines(), entry: null }); setError(''); setNotice('') }}>New journal draft</button>}
      {!data.entries.length && !form && <p>No journal entries for this company yet.</p>}
      {data.entries.filter((entry) => section === 'history' || entry.status === 'draft').map((entry) => {
        const period = data.periods.find((item) => item.key === entry.periodKey)
        return <article className="accounting-entry" key={entry.id}><strong>{entry.memo}</strong><p>{entry.date} · {entry.status} · Version {entry.version} · {formatCents(entry.lines.reduce((sum, line) => sum + line.debitCents, 0))}</p>
          {section === 'history' ? <ul>{entry.lines.map((line) => <li key={line.id}>{data.accounts.find((account) => account.id === line.accountId)?.name ?? 'Account unavailable'}: Debit {formatCents(line.debitCents)} / Credit {formatCents(line.creditCents)}{line.memo ? ` · ${line.memo}` : ''}</li>)}</ul> : <div className="accounting-actions"><button className="secondary-button" disabled={busy || period?.status !== 'open'} onClick={() => edit(entry)}>Edit draft</button><button className="secondary-button" disabled={busy} onClick={() => validateSaved(entry)}>Validate draft</button><button className="secondary-button" disabled={busy || period?.status !== 'open'} onClick={() => { setDeleting(entry); setReason(''); setError('') }}>Delete draft</button>{period?.status !== 'open' && <span>Period is not open; this draft cannot be edited.</span>}</div>}
        </article>
      })}
      {data.nextCursor && <button className="secondary-button" disabled={busy} onClick={loadMore}>Load more entries</button>}
      {section === 'history' && mode === 'local-api' && <section><h3>Recent journal audit history</h3><p>Showing up to 100 most recent journal events, including deletions.</p>{audit && (audit.length ? <ul>{audit.map((event) => <li key={event.id}>{event.action} · {event.memo ?? 'Journal'} · version {event.resultingVersion} · {event.createdAt} · actor {event.actorId} · {event.recordId}{event.reason ? ` · Reason: ${event.reason}` : ''}</li>)}</ul> : <p>No journal audit events yet.</p>)}</section>}
      {deleting && <div className="data-state-message" role="group" aria-label="Confirm draft deletion"><strong>Delete “{deleting.memo}”?</strong><p>{mode === 'fictional' ? 'This removes the draft from the fictional workspace.' : 'This soft-deletes the draft in the test ledger.'}</p><label>Reason for deletion<input value={reason} maxLength={2000} onChange={(event) => setReason(event.target.value)} /></label><div className="accounting-actions"><button className="primary-button" disabled={busy} onClick={remove}>Confirm delete</button><button className="secondary-button" disabled={busy} onClick={() => setDeleting(null)}>Cancel</button></div></div>}
      {form && <form className="accounting-form" onSubmit={save}>
        <h3>{form.entry ? 'Edit journal draft' : 'New journal draft'}</h3>
        <label>Date<input type="date" value={form.date} disabled={Boolean(form.entry) || busy} onChange={(event) => setForm({ ...form, date: event.target.value })} /></label>
        <label>Description<input value={form.memo} maxLength={2000} disabled={busy} onChange={(event) => setForm({ ...form, memo: event.target.value })} /></label>
        {!editable && <p role="status">Drafts cannot be saved in a closed, locked, or unavailable period.</p>}
        {form.lines.map((line, index) => <fieldset className="accounting-line" key={index} disabled={busy}><legend>Line {index + 1}</legend>
          <label>Account<select value={line.accountId} onChange={(event) => changeLine(index, { accountId: event.target.value })}><option value="">Choose account</option>{data.accounts.filter((account) => account.status === 'active').map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}</select></label>
          <label>Debit<input inputMode="decimal" value={line.debit} onChange={(event) => changeLine(index, { debit: event.target.value })} /></label>
          <label>Credit<input inputMode="decimal" value={line.credit} onChange={(event) => changeLine(index, { credit: event.target.value })} /></label>
          <label>Line description<input value={line.memo ?? ''} maxLength={1000} onChange={(event) => changeLine(index, { memo: event.target.value })} /></label>
          {form.lines.length > 2 && <button type="button" className="text-button" onClick={() => setForm({ ...form, lines: form.lines.filter((_, position) => position !== index) })}>Remove line {index + 1}</button>}
        </fieldset>)}
        <button type="button" className="secondary-button" disabled={busy || form.lines.length >= 200} onClick={() => setForm({ ...form, lines: [...form.lines, { accountId: '', debit: '', credit: '', memo: '' }] })}>Add line</button>
        {readiness && <div aria-live="polite"><p>Total debits: {formatCents(readiness.debitCents)} · Total credits: {formatCents(readiness.creditCents)}</p><p>{readiness.ready ? 'Debits and credits balance.' : readiness.reasons.join(' ')}</p></div>}
        <div className="accounting-actions"><button type="submit" className="primary-button" disabled={busy}>Save draft</button><button type="button" className="secondary-button" disabled={busy} onClick={() => { setForm(null); setError('') }}>Cancel</button></div>
      </form>}
    </section>}
  </section>
}
