import 'dotenv/config'
import pg from 'pg'
import { assertMigrationsCurrent } from './migrations.js'
import { provisionOwner } from './provisionOwner.js'
import { validateOwnerIdentity } from './ownerMembership.js'

class ProvisionInputError extends Error {}

async function main() {
  if (!process.argv.includes('--approve-owner-provision')) throw new ProvisionInputError('Explicit --approve-owner-provision is required.')
  const databaseUrl = process.env.DATABASE_URL?.trim()
  const firmId = process.env.LEDGEROPS_OWNER_FIRM_ID
  const issuer = process.env.OIDC_ISSUER_URL
  const subject = process.env.LEDGEROPS_OWNER_SUBJECT
  if (!databaseUrl || !firmId || !issuer || !subject) throw new ProvisionInputError('DATABASE_URL, LEDGEROPS_OWNER_FIRM_ID, OIDC_ISSUER_URL and LEDGEROPS_OWNER_SUBJECT are required.')
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(firmId)) throw new ProvisionInputError('LEDGEROPS_OWNER_FIRM_ID must be a UUID.')
  try { validateOwnerIdentity({ issuer, subject }) } catch { throw new ProvisionInputError('OIDC issuer or subject is invalid.') }
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 })
  try {
    await assertMigrationsCurrent(pool)
    await provisionOwner(pool, firmId, issuer, subject)
    console.log('Owner membership provisioned. Verified email allowlisting remains required for sign-in.')
  } finally {
    await pool.end()
  }
}

main().catch((error: unknown) => {
  if (error instanceof ProvisionInputError) console.error(error.message)
  else if (error instanceof AggregateError) console.error('Owner provisioning failed; rollback was not confirmed. Database details are suppressed.')
  else console.error('Owner provisioning failed. Check the existing firm, identity and membership; database details are suppressed.')
  process.exitCode = 1
})
