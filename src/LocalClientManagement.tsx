import { useEffect, useMemo, useState } from 'react'
import { LocalQuickBooksPanel, localQuickBooksAvailable } from './LocalQuickBooksPanel'
import {
  archiveLocalClient,
  createLocalClient,
  initializeLocalClient,
  listLocalClients,
  LocalClientCreateUncertainError,
  LocalClientSetupError,
  updateLocalClient,
  type LocalClient,
  type LocalClientDetails,
  type LocalClientList,
  type LocalAccountingSoftware,
} from './services/localClientApi'

const emptyDetails: LocalClientDetails = {
  name: '',
  contactName: '',
  email: '',
  phone: '',
  businessType: '',
  notes: '',
  accountingSoftware: 'none',
}
const softwareLabels: Record<LocalAccountingSoftware, string> = {
  quickbooks_online: 'QuickBooks Online',
  xero: 'Xero',
  other: 'Other software',
  none: 'None',
}

export function LocalClientManagement({ onOpen }: { onOpen: (client: Pick<LocalClient, 'id' | 'name'>) => void }) {
  const [result, setResult] = useState<LocalClientList | null>(null)
  const [available, setAvailable] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [listFailed, setListFailed] = useState(false)
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [editing, setEditing] = useState<LocalClient | null>(null)
  const [dialog, setDialog] = useState<'add' | 'edit' | null>(null)
  const [step, setStep] = useState(1)
  const [details, setDetails] = useState<LocalClientDetails>(emptyDetails)
  const [busy, setBusy] = useState(false)
  const [archiving, setArchiving] = useState<LocalClient | null>(null)
  const [recoveryClient, setRecoveryClient] = useState<LocalClient | null>(null)
  const [quickBooksAvailable, setQuickBooksAvailable] = useState(false)
  const [quickBooksMessage, setQuickBooksMessage] = useState('')

  const refresh = async () => {
    try {
      const value = await listLocalClients()
      if (value === null && result !== null) throw new Error('Local PostgreSQL client management is no longer available. Check the local accounting server.')
      setAvailable(value !== null)
      setResult(value)
      setError('')
      setListFailed(false)
      return value !== null
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Clients could not be loaded.')
      setListFailed(true)
      return false
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void refresh() }, [])
  useEffect(() => {
    void localQuickBooksAvailable().then(setQuickBooksAvailable).catch(() => setQuickBooksMessage('QuickBooks availability could not be checked.'))
    const url = new URL(window.location.href)
    const result = url.searchParams.get('local_quickbooks')
    if (result) {
      setQuickBooksMessage(result === 'connected' ? 'QuickBooks Sandbox connected.'
        : result === 'realm_in_use' ? 'That Sandbox company is already connected to another client. No token exchange was attempted.'
        : result === 'revoke_unconfirmed' ? 'Sandbox verification failed and revocation was not confirmed. Revoke access in Intuit before retrying.'
          : 'QuickBooks Sandbox connection failed. If you authorized access, revoke it in Intuit before retrying.')
      url.searchParams.delete('local_quickbooks')
      window.history.replaceState(window.history.state, '', url.toString())
    }
  }, [])

  const visible = useMemo(() => (result?.clients ?? [])
    .filter((client) => showArchived || !client.archived)
    .filter((client) => `${client.name} ${client.contactName} ${client.email} ${client.businessType}`.toLowerCase().includes(query.trim().toLowerCase())),
  [result, query, showArchived])

  const startAdd = () => {
    setEditing(null)
    setDetails(emptyDetails)
    setStep(1)
    setDialog('add')
    setError('')
  }

  const startEdit = (client: LocalClient) => {
    setEditing(client)
    setDetails({
      name: client.name,
      contactName: client.contactName,
      email: client.email,
      phone: client.phone,
      businessType: client.businessType,
      notes: client.notes,
      accountingSoftware: client.accountingSoftware,
    })
    setStep(1)
    setDialog('edit')
    setError('')
  }

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      if (editing) {
        await updateLocalClient(editing.id, editing.version, details)
        setDialog(null)
        await refresh()
      } else {
        const client = await createLocalClient(details)
        setDialog(null)
        await refresh()
        onOpen(client)
      }
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'The client could not be saved.'
      if (failure instanceof LocalClientSetupError) {
        setRecoveryClient(failure.client)
        setDialog(null)
      } else if (failure instanceof LocalClientCreateUncertainError) {
        setDialog(null)
      }
      const refreshed = await refresh()
      setError(refreshed ? message : `${message} The client list could not be refreshed; reload it before creating another client.`)
    } finally {
      setBusy(false)
    }
  }

  const openBooks = async (client: LocalClient) => {
    setBusy(true)
    setError('')
    try {
      await initializeLocalClient(client.id)
      setRecoveryClient(null)
      onOpen(client)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Client books could not be opened.')
    } finally {
      setBusy(false)
    }
  }

  const archive = async () => {
    if (!archiving) return
    setBusy(true)
    setError('')
    try {
      await archiveLocalClient(archiving.id, archiving.version)
      setArchiving(null)
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The client could not be archived.')
    } finally {
      setBusy(false)
    }
  }

  if (loading) return <section className="local-clients panel" aria-label="Connected PostgreSQL clients"><p role="status">Checking connected PostgreSQL clients...</p></section>
  if (!available && error) return <section className="local-clients panel" aria-label="Connected PostgreSQL clients">
    <p className="inline-error" role="alert">{error}</p>
    <button type="button" className="secondary-button" onClick={() => void refresh()}>Retry loading clients</button>
  </section>
  if (!available) return null

  return (
    <section className="local-clients panel" aria-labelledby="local-clients-heading">
      <div className="panel-heading">
        <div>
          <h3 id="local-clients-heading">Connected PostgreSQL clients</h3>
          <p className="muted">Each client has separate books and company-scoped access.</p>
        </div>
        <button className="primary-button" type="button" onClick={startAdd} disabled={busy || !result?.managementAvailable || result.accountType !== 'bookkeeper'}>
          Add Client <span>+</span>
        </button>
      </div>
      {!result?.managementAvailable
        ? <p className="inline-notice" role="status">Client onboarding is not enabled for this existing local database. To preserve its immutable account type and data, use a fresh local Bookkeeper workspace for multi-client setup.</p>
        : result.accountType !== 'bookkeeper' && <p className="inline-notice" role="status">This existing Business workspace allows one active company. Its account type is immutable; multi-client setup requires a fresh local Bookkeeper workspace.</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      {quickBooksMessage && <p role="status">{quickBooksMessage}</p>}
      {listFailed && <button type="button" className="secondary-button" disabled={busy} onClick={() => void refresh()}>Retry loading clients</button>}
      {recoveryClient && <div className="inline-notice">
        <p>Setup is incomplete for {recoveryClient.name}.</p>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => void openBooks(recoveryClient)}>Retry setup</button>
      </div>}
      <div className="local-client-toolbar">
        <label>Search clients
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Business, contact, or email" />
        </label>
        <label className="checkbox-label">
          <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
          Show archived
        </label>
      </div>
      {visible.length === 0
        ? <p className="muted">{query ? 'No clients match this search.' : 'No clients to show yet.'}</p>
        : <div className="local-client-list">
          {visible.map((client) => <article className={`local-client-card${quickBooksAvailable ? ' local-client-card-with-sandbox' : ''}`} key={client.id}>
            <div>
              <h4>{client.name}</h4>
              <p>{client.contactName || 'No contact added'}{client.email ? ` · ${client.email}` : ''}</p>
              <small>{client.businessType || 'Business type not set'} · {softwareLabels[client.accountingSoftware]}</small>
              {client.archived && <span className="status-badge">Archived</span>}
            </div>
            <div className="local-client-actions">
              {!client.archived && <button type="button" className="secondary-button" disabled={busy} onClick={() => void openBooks(client)}>Open Books</button>}
              {!client.archived && <button type="button" className="text-button" disabled={busy} onClick={() => startEdit(client)}>Edit</button>}
              {!client.archived && <button type="button" className="text-button danger-text" disabled={busy} onClick={() => setArchiving(client)}>Archive</button>}
            </div>
            {quickBooksAvailable && <LocalQuickBooksPanel companyId={client.id} archived={client.archived} />}
          </article>)}
        </div>}

      {dialog && <div className="local-client-dialog-backdrop">
        <section className="local-client-dialog panel" role="dialog" aria-modal="true" aria-labelledby="client-dialog-title">
          <div className="panel-heading">
            <div>
              <h3 id="client-dialog-title">{dialog === 'add' ? 'Add Client' : 'Edit Client'}</h3>
              {dialog === 'add' && <p className="muted">Step {step} of 4</p>}
            </div>
            <button type="button" className="text-button" onClick={() => setDialog(null)} disabled={busy}>Close</button>
          </div>
          {dialog === 'add' && <ol className="wizard-progress" aria-label="Client setup progress">
            {['Business information', 'Accounting software', 'Financial connections', 'Finish'].map((label, index) =>
              <li key={label} aria-current={step === index + 1 ? 'step' : undefined}>{label}</li>)}
          </ol>}

          {(step === 1 || dialog === 'edit') && <div className="client-form-grid">
            <label>Business name *
              <input autoFocus value={details.name} maxLength={200} required onChange={(event) => setDetails({ ...details, name: event.target.value })} />
            </label>
            <label>Contact name
              <input value={details.contactName} maxLength={200} onChange={(event) => setDetails({ ...details, contactName: event.target.value })} />
            </label>
            <label>Email
              <input type="email" value={details.email} maxLength={254} onChange={(event) => setDetails({ ...details, email: event.target.value })} />
            </label>
            <label>Phone
              <input type="tel" value={details.phone} maxLength={64} onChange={(event) => setDetails({ ...details, phone: event.target.value })} />
            </label>
            <label>Business type
              <input value={details.businessType} maxLength={100} placeholder="For example, retail or consulting" onChange={(event) => setDetails({ ...details, businessType: event.target.value })} />
            </label>
            <label className="wide-field">Notes
              <textarea value={details.notes} maxLength={2000} rows={3} onChange={(event) => setDetails({ ...details, notes: event.target.value })} />
            </label>
          </div>}

          {dialog === 'add' && step === 2 && <fieldset className="wizard-options">
            <legend>Which accounting software does this business use?</legend>
            {(['quickbooks_online', 'xero', 'other', 'none'] as const).map((value) =>
              <label key={value}><input type="radio" name="accounting-software" checked={details.accountingSoftware === value} onChange={() => setDetails({ ...details, accountingSoftware: value })} />{softwareLabels[value]}</label>)}
            {details.accountingSoftware === 'xero' && <p className="muted">Xero is recorded as a preference; an integration is not available yet.</p>}
          </fieldset>}

          {dialog === 'add' && step === 3 && <div className="connection-status-list">
            <p>Connections can be set up after creating the client.</p>
            <div><strong>QuickBooks Online Sandbox</strong><span>{quickBooksAvailable ? 'Connect separately from the client list after setup.' : 'Unavailable until explicitly enabled for this local workspace.'}</span></div>
            <div><strong>Bank connection with Plaid</strong><span>Unavailable: official Plaid Link and Sandbox infrastructure are not configured.</span></div>
            <div><strong>Import bank statements (CSV)</strong><span>Unavailable: a company-scoped, review-only importer is not implemented.</span></div>
            <button type="button" className="secondary-button" onClick={() => setStep(4)}>Skip for now</button>
          </div>}

          {dialog === 'add' && step === 4 && <div className="client-review">
            <p>Client: <strong>{details.name || 'Business name required'}</strong></p>
            <p>Accounting software: <strong>{softwareLabels[details.accountingSoftware]}</strong></p>
            <p>Financial connections: <strong>Skipped</strong></p>
            <p className="muted">A separate local company record and accounting periods will be created. The chart of accounts starts empty; no journal entry will be posted.</p>
          </div>}

          {error && <p className="inline-error" role="alert">{error}</p>}
          <div className="dialog-actions">
            {dialog === 'add' && step > 1 && <button type="button" className="secondary-button" disabled={busy} onClick={() => setStep((value) => value - 1)}>Back</button>}
            {dialog === 'edit'
              ? <button type="button" className="primary-button" disabled={busy || !details.name.trim()} onClick={() => void submit()}>{busy ? 'Saving…' : 'Save changes'}</button>
              : step === 1
                ? <button type="button" className="primary-button" disabled={!details.name.trim()} onClick={() => setStep(2)}>Continue</button>
                : step === 2
                  ? <button type="button" className="primary-button" onClick={() => setStep(3)}>Continue</button>
                  : step === 4
                    ? <button type="button" className="primary-button" disabled={busy || !details.name.trim()} onClick={() => void submit()}>{busy ? 'Saving…' : 'Save Client & Open Books'}</button>
                    : null}
          </div>
        </section>
      </div>}

      {archiving && <div className="local-client-dialog-backdrop">
        <section className="local-client-dialog panel" role="dialog" aria-modal="true" aria-labelledby="archive-client-title">
          <h3 id="archive-client-title">Archive {archiving.name}?</h3>
          <p>Archiving preserves this client and its accounting history. It prevents further book changes; it does not delete data.</p>
          <div className="dialog-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setArchiving(null)}>Cancel</button>
            <button type="button" className="danger-button" disabled={busy} onClick={() => void archive()}>{busy ? 'Archiving…' : 'Confirm archive'}</button>
          </div>
        </section>
      </div>}
    </section>
  )
}
