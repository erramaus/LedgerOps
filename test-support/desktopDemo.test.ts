import { describe, expect, it, vi } from 'vitest'
import net from 'node:net'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { createDesktopDemoService, DesktopDemoError } from '../desktop-demo/service.js'
import { DEMO_CLIENT_ID, DEMO_CLIENT_NAME, DEMO_PERIODS, demoLedger } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS, getAdditionalDemoCompany } from '../shared/demoCompanyBooks.js'
import { demoReport } from '../shared/demoMonthEnd.js'

describe('isolated desktop demo capabilities', () => {
  it('exposes only the five existing fictional fixture companies', () => {
    const service = createDesktopDemoService()
    const companies = service.dispatch({ operation: 'companies.list' })
    expect(companies).toEqual([
      { id: DEMO_CLIENT_ID, name: DEMO_CLIENT_NAME, visited: false },
      ...ADDITIONAL_DEMO_CLIENT_IDS.map((id) => ({ id, name: getAdditionalDemoCompany(id)!.clientName, visited: false })),
    ])
    expect((companies as unknown[])).toHaveLength(5)
    expect(service.dispatch({ operation: 'company.read', companyId: DEMO_CLIENT_ID })).toMatchObject({
      id: DEMO_CLIENT_ID, periods: DEMO_PERIODS, ledger: demoLedger,
    })
  })

  it('uses the existing report calculations and keeps companies scoped', () => {
    const service = createDesktopDemoService()
    for (const id of [DEMO_CLIENT_ID, ...ADDITIONAL_DEMO_CLIENT_IDS]) {
      const ledger = id === DEMO_CLIENT_ID ? demoLedger : getAdditionalDemoCompany(id)!.ledger
      expect(service.dispatch({ operation: 'company.read', companyId: id })).toMatchObject({ id, ledger })
      const report = service.dispatch({ operation: 'report.read', companyId: id, period: '2026-08', report: 'profit-loss' })
      expect(report).toEqual(demoReport('profit-loss', { start: '2026-08-01', end: '2026-08-31', label: '2026-08' }, ledger))
    }
    expect(() => service.dispatch({ operation: 'company.read', companyId: 'quickbooks-sandbox' })).toThrowError(/fictional demo company/)
    expect(() => service.dispatch({ operation: 'report.read', companyId: DEMO_CLIENT_ID, period: '2025-01', report: 'profit-loss' })).toThrowError(/No fictional demo books/)
  })

  it('keeps state per company and discards it on a new service instance', () => {
    const service = createDesktopDemoService()
    expect(service.dispatch({ operation: 'visit.set', companyId: DEMO_CLIENT_ID, visited: true })).toEqual({
      companyId: DEMO_CLIENT_ID, visited: true, durable: false,
    })
    expect(service.dispatch({ operation: 'company.read', companyId: DEMO_CLIENT_ID })).toMatchObject({ visited: true })
    expect(service.dispatch({ operation: 'company.read', companyId: ADDITIONAL_DEMO_CLIENT_IDS[0] })).toMatchObject({ visited: false })
    expect(createDesktopDemoService().dispatch({ operation: 'company.read', companyId: DEMO_CLIENT_ID })).toMatchObject({ visited: false })
  })

  it('does not retain state across separate process launches', () => {
    const moduleUrl = pathToFileURL(path.resolve('desktop-demo/service.ts')).href
    const script = `
      import { createDesktopDemoService } from ${JSON.stringify(moduleUrl)};
      const service = createDesktopDemoService();
      if (process.argv[1] === 'write') {
        service.dispatch({ operation: 'visit.set', companyId: ${JSON.stringify(DEMO_CLIENT_ID)}, visited: true });
        service.dispatch({ operation: 'request.create', companyId: ${JSON.stringify(DEMO_CLIENT_ID)}, question: 'Fictional question' });
      }
      console.log(JSON.stringify({
        visited: service.dispatch({ operation: 'company.read', companyId: ${JSON.stringify(DEMO_CLIENT_ID)} }).visited,
        requests: service.dispatch({ operation: 'requests.list', companyId: ${JSON.stringify(DEMO_CLIENT_ID)} }).length
      }));
    `
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
    for (const [mode, expected] of [['write', '{"visited":true,"requests":1}'], ['read', '{"visited":false,"requests":0}']]) {
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, mode], { encoding: 'utf8', env })
      expect(child.error).toBeUndefined()
      expect(child.status, child.stderr).toBe(0)
      expect(child.stdout.trim()).toBe(expected)
    }
  })

  it('returns copies rather than exposing shared fixture state', () => {
    const service = createDesktopDemoService()
    const result = service.dispatch({ operation: 'company.read', companyId: DEMO_CLIENT_ID }) as { ledger: { entries: unknown[] } }
    result.ledger.entries.length = 0
    expect(service.dispatch({ operation: 'company.read', companyId: DEMO_CLIENT_ID })).toMatchObject({ ledger: { entries: demoLedger.entries } })
    expect(demoLedger.entries.length).toBeGreaterThan(0)
  })

  it('rejects network, filesystem, QuickBooks, production and arbitrary requests without invoking I/O', () => {
    const service = createDesktopDemoService()
    const fetch = vi.spyOn(globalThis, 'fetch')
    const connect = vi.spyOn(net, 'connect')
    const read = vi.spyOn(fs, 'readFileSync')
    try {
      for (const request of [
        { operation: 'network.fetch', url: 'https://example.invalid' },
        { operation: 'filesystem.read', path: 'example' },
        { operation: 'quickbooks.connect' },
        { operation: 'api.call', path: '/api/companies' },
        { operation: 'database.query', query: 'SELECT 1' },
        { operation: 'company.read', companyId: DEMO_CLIENT_ID, url: 'https://example.invalid' },
        { operation: 'visit.set', companyId: DEMO_CLIENT_ID, visited: true, note: 'arbitrary text' },
      ]) expect(() => service.dispatch(request)).toThrow(DesktopDemoError)
      service.dispatch({ operation: 'companies.list' })
      service.dispatch({ operation: 'report.read', companyId: DEMO_CLIENT_ID, period: '2026-08', report: 'profit-loss' })
      expect(fetch).not.toHaveBeenCalled()
      expect(connect).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
      connect.mockRestore()
      read.mockRestore()
    }
  })

  it('rejects malformed or unsupported operations explicitly', () => {
    const service = createDesktopDemoService()
    for (const request of [null, [], {}, { operation: 'companies.list', extra: true },
      { operation: 'visit.set', companyId: DEMO_CLIENT_ID, visited: 'true' },
      { operation: 'report.read', companyId: DEMO_CLIENT_ID, period: '2026-08', report: 'unknown' }]) {
      expect(() => service.dispatch(request)).toThrow(DesktopDemoError)
    }
  })
})
