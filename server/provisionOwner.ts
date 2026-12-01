import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { validateOwnerIdentity } from './ownerMembership.js'

/** Explicit administrative operation; never called by login or an HTTP route. */
export async function provisionOwner(pool: Pool, firmId: string, issuer: string, subject: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(firmId)) throw new Error('A valid existing firm ID is required.')
  validateOwnerIdentity({ issuer, subject })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const firm = await client.query('SELECT id FROM firms WHERE id=$1 FOR UPDATE', [firmId])
    if (firm.rowCount !== 1) throw new Error('Firm not found.')
    await client.query(
      'INSERT INTO firm_users (id, oidc_issuer, oidc_subject) VALUES ($1,$2,$3) ON CONFLICT (oidc_issuer, oidc_subject) DO NOTHING',
      [randomUUID(), issuer, subject],
    )
    const user = await client.query<{ id: string }>('SELECT id FROM firm_users WHERE oidc_issuer=$1 AND oidc_subject=$2', [issuer, subject])
    if (user.rowCount !== 1) throw new Error('Unable to resolve provisioned user.')
    await client.query("INSERT INTO firm_memberships (firm_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [firmId, user.rows[0].id])
    await client.query('COMMIT')
  } catch (error) {
    try { await client.query('ROLLBACK') } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Owner provisioning failed and rollback was not confirmed.')
    }
    throw error
  } finally {
    client.release()
  }
}
