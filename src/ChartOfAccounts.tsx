import { useEffect, useState, type FormEvent } from 'react'
import { ACCOUNT_CLASSES, validateAccountInput, type AccountInput } from '../shared/companyAccounts'
import type { CompanyLedgerAccount } from '../shared/companyLedger'
import type { AccountAuditEvent, AccountingWorkspaceProvider } from './services/accountingWorkspaceProvider'

type AccountForm = { input: AccountInput; account: CompanyLedgerAccount | null }
const labels: Record<AccountInput['accountClass'], string> = {
  asset: 'Asset', liability: 'Liability', equity: 'Equity', income: 'Income',
  cogs: 'Cost of goods sold', expense: 'Expense', other_income: 'Other income', other_expense: 'Other expense',
}
const describe = (value: unknown) => {
  if (!value || typeof value !== 'object') return 'Details unavailable'
  const account = value as Record<string, unknown>
  return [account.code, account.name, account.accountClass, account.status, account.description]
    .filter((item): item is string => typeof item === 'string' && item.length > 0).join(' · ')
}

export function ChartOfAccounts({ companyId, accounts, provider, mode, revision, onChanged }: {
  companyId: string
  accounts: CompanyLedgerAccount[]
  provider: AccountingWorkspaceProvider
  mode: 'fictional' | 'test-api' | 'local-api'
  revision: number
  onChanged: (message: string) => void
}) {
  const [search, setSearch] = useState('')
  const [accountType, setAccountType] = useState('all')
  const [status, setStatus] = useState('all')
  const [form, setForm] = useState<AccountForm | null>(null)
  const [archiving, setArchiving] = useState<CompanyLedgerAccount | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [audit, setAudit] = useState<AccountAuditEvent[] | null>(null)
  const ready = mode !== 'local-api' || accounts.every((account) =>
    typeof account.description === 'string' && typeof account.systemManaged === 'boolean' && typeof account.hasJournalReferences === 'boolean')
  const manageable = ready && Boolean(provider.createAccount && provider.editAccount && provider.archiveAccount)

  useEffect(() => {
    if (!ready || !provider.accountAudit || mode === 'test-api') return
    let active = true
    provider.accountAudit(companyId).then((events) => { if (active) setAudit(events) },
      (failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'Account history is unavailable.') })
    return () => { active = false }
  }, [companyId, mode, provider, ready, revision])

  const filtered = accounts.filter((account) =>
    `${account.code} ${account.name} ${account.description ?? ''}`.toLowerCase().includes(search.toLowerCase())
    && (accountType === 'all' || account.accountClass === accountType)
    && (status === 'all' || account.status === status))
  const locked = Boolean(form?.account && (form.account.systemManaged || form.account.hasJournalReferences))

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!form || !provider.createAccount || !provider.editAccount) return
    const problem = validateAccountInput(form.input)
    if (problem) { setError(problem); return }
    setBusy(true); setError('')
    try {
      if (form.account) await provider.editAccount(companyId, form.account.id, form.account.version, form.input)
      else await provider.createAccount(companyId, form.input)
      setForm(null)
      onChanged(form.account ? 'Account changes saved.' : 'Account created.')
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Unable to save the account.') }
    finally { setBusy(false) }
  }
  const archive = async () => {
    if (!archiving || !provider.archiveAccount) return
    setBusy(true); setError('')
    try {
      await provider.archiveAccount(companyId, archiving.id, archiving.version)
      setArchiving(null)
      onChanged('Account archived.')
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Unable to archive the account.') }
    finally { setBusy(false) }
  }
  const startEdit = (account: CompanyLedgerAccount) => {
    setError(''); setArchiving(null)
    setForm({ account, input: { code: account.code, name: account.name, description: account.description ?? '', accountClass: account.accountClass } })
  }

  return <section className="panel accounting-panel">
    <h2>Chart of accounts</h2>
    {!ready && <p role="alert">Account management requires the updated local server and database. Restart the local accounting launcher.</p>}
    {manageable && !form && <button className="primary-button" onClick={() => {
      setError(''); setArchiving(null); setForm({ account: null, input: { code: '', name: '', description: '', accountClass: 'asset' } })
    }}>New account</button>}
    {error && <div role="alert" className="data-state-message error">{error}
      <button className="text-button" onClick={() => { setError(''); setForm(null); setArchiving(null); onChanged('Accounts reloaded.') }}>Reload accounts</button>
    </div>}
    <div className="accounting-filters">
      <label>Search accounts<input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Number, name, or description" /></label>
      <label>Account type<select value={accountType} onChange={(event) => setAccountType(event.target.value)}><option value="all">All types</option>{ACCOUNT_CLASSES.map((type) => <option key={type} value={type}>{labels[type]}</option>)}</select></label>
      <label>Status<select value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">All statuses</option><option value="active">Active</option><option value="inactive">Archived</option></select></label>
    </div>
    {filtered.length ? <div className="accounting-table"><table><thead><tr><th>Number</th><th>Name</th><th>Description</th><th>Type</th><th>Status</th>{manageable && <th>Actions</th>}</tr></thead><tbody>{filtered.map((account) => {
      const protectedAccount = account.systemManaged || account.hasJournalReferences
      return <tr key={account.id}><td>{account.code}</td><td>{account.name}</td><td>{account.description || '—'}</td><td>{labels[account.accountClass]}</td><td>{account.status === 'active' ? 'Active' : 'Archived'}{account.systemManaged && ' (system)'}</td>
        {manageable && <td><div className="accounting-actions"><button className="secondary-button" disabled={busy} onClick={() => startEdit(account)}>Edit {account.name}</button>
          <button className="secondary-button danger-text" disabled={busy || account.status !== 'active' || protectedAccount} onClick={() => { setError(''); setForm(null); setArchiving(account) }}>Archive {account.name}</button></div>
          {protectedAccount && <small>{account.systemManaged ? 'System account' : 'Referenced by a journal'}: number, type, and status are protected.</small>}</td>}</tr>
    })}</tbody></table></div> : <p>No accounts match these filters.</p>}
    {form && <form className="accounting-form" onSubmit={save}>
      <h3>{form.account ? 'Edit account' : 'New account'}</h3>
      {locked && <p>System and journal-referenced accounts keep their number and type. Names and descriptions can still be edited.</p>}
      <label>Account number<input required maxLength={40} disabled={busy || locked} value={form.input.code} onChange={(event) => setForm({ ...form, input: { ...form.input, code: event.target.value } })} /></label>
      <label>Account name<input required maxLength={200} disabled={busy} value={form.input.name} onChange={(event) => setForm({ ...form, input: { ...form.input, name: event.target.value } })} /></label>
      <label>Account description<textarea maxLength={1000} disabled={busy} value={form.input.description} onChange={(event) => setForm({ ...form, input: { ...form.input, description: event.target.value } })} /></label>
      <label>Account type<select disabled={busy || locked} value={form.input.accountClass} onChange={(event) => {
        const selected = ACCOUNT_CLASSES.find((type) => type === event.target.value)
        if (selected) setForm({ ...form, input: { ...form.input, accountClass: selected } })
      }}>{ACCOUNT_CLASSES.map((type) => <option key={type} value={type}>{labels[type]}</option>)}</select></label>
      <div className="accounting-actions"><button className="primary-button" disabled={busy}>Save account</button><button type="button" className="secondary-button" disabled={busy} onClick={() => { setForm(null); setError('') }}>Cancel</button></div>
    </form>}
    {archiving && <div className="data-state-message" role="group" aria-label="Confirm account archive">
      <strong>Archive “{archiving.name}”?</strong><p>It will remain in the chart as archived and cannot be used in new drafts.</p>
      <div className="accounting-actions"><button className="primary-button danger-text" disabled={busy} onClick={archive}>Confirm archive</button><button className="secondary-button" disabled={busy} onClick={() => setArchiving(null)}>Cancel</button></div>
    </div>}
    {audit && <section><h3>Recent account history</h3><p>Showing up to 100 recent account changes.</p>{audit.length ? <ul>{audit.map((event) => <li key={event.id}>
      {event.action} · version {event.resultingVersion} · {event.createdAt} · actor {event.actorId}
      {event.details.previous !== undefined && <div>Before: {describe(event.details.previous)}</div>}
      <div>After: {describe(event.details.current)}</div>
    </li>)}</ul> : <p>No account changes yet.</p>}</section>}
  </section>
}
