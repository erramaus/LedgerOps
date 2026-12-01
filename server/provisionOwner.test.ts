import type { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { provisionOwner } from './provisionOwner.js'

const firmId = 'c6ac5425-70bb-4ae3-b86f-dae912240aa5'

describe('owner provisioning transaction', () => {
  it('rolls back user creation when the membership insert fails', async () => {
    const calls: string[] = []
    const client = {
      query: vi.fn(async (sql: string) => {
        calls.push(sql)
        if (sql.startsWith('SELECT id FROM firms')) return { rowCount: 1, rows: [{ id: firmId }] }
        if (sql.startsWith('SELECT id FROM firm_users')) return { rowCount: 1, rows: [{ id: 'user-id' }] }
        if (sql.startsWith('INSERT INTO firm_memberships')) throw new Error('test failure')
        return { rowCount: 1, rows: [] }
      }),
      release: vi.fn(),
    }
    const pool = { connect: async () => client } as unknown as Pool
    await expect(provisionOwner(pool, firmId, 'https://idp.example', 'owner')).rejects.toThrow('test failure')
    expect(calls[0]).toBe('BEGIN')
    expect(calls).toContain('ROLLBACK')
    expect(calls).not.toContain('COMMIT')
    expect(client.release).toHaveBeenCalledOnce()
  })

  it('rejects invalid input before opening a database connection', async () => {
    const pool = { connect: vi.fn() } as unknown as Pool
    await expect(provisionOwner(pool, firmId, 'https://idp.example', 'bad\u0000subject')).rejects.toThrow()
    await expect(provisionOwner(pool, 'invalid', 'https://idp.example', 'owner')).rejects.toThrow()
    expect(pool.connect).not.toHaveBeenCalled()
  })
})
