import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import App from './App'
import { demoDataService } from './services/demoDataService'
const { clients } = demoDataService

const html = renderToStaticMarkup(<App user={{ sub: 'u1', email: 'pat@example.com', name: 'Pat Bookkeeper' }} onSignOut={() => undefined} />)

const metric = (label: string) => new RegExp(`${label}</span><strong>([^<]+)</strong>`).exec(html)?.[1]

describe('dashboard first render (demo data)', () => {
  it('shows the client count while server-dependent queue totals are loading', () => {
    expect(metric('Clients')).toBe(String(clients.length))
    for (const label of ['Clients needing attention', 'Month ends open', 'Transactions to review', 'Reconciliation issues', 'Overdue invoices', 'Overdue bills', 'Client questions', 'High priority']) {
      expect(metric(label)).toBe('Not available')
    }
  })

  it('no longer contains the old hardcoded totals or names', () => {
    expect(html).not.toContain('Jordan')
    expect(html).not.toContain('September 7, 2026')
    expect(html).not.toContain('14 transactions')
    expect(html).not.toMatch(/Month end<\/span><strong>90%/)
  })

  it('makes the active data source and client selection obvious', () => {
    expect(html).toContain('source-badge demo')
    expect(html).toMatch(/<option value=""[^>]*>All clients<\/option>/)
    clients.forEach((client) => expect(html).toContain(`>${client.name}</option>`))
    expect(html).toContain('Pat Bookkeeper')
  })

  it('lists the highest-priority task first in Today’s work', () => {
    const firstCard = /review-card[^>]*>.*?priority-badge (\w+)/s.exec(html)?.[1]
    expect(firstCard).toBe('high')
    expect(html).toContain('Today&#x27;s work')
  })

  it('explains why request-dependent figures are unavailable on the first render', () => {
    expect(html).toContain('Loading client requests...')
    expect(html).not.toContain('No server requests in this scope.')
  })
})
