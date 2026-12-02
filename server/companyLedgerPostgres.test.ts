import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { migrations, runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
if (!database.ok && process.env.LEDGEROPS_REQUIRE_POSTGRES === 'true') {
  throw new Error(`Required company ledger PostgreSQL tests cannot run: ${database.reason}`)
}

type Active = { schema: IsolatedSchema; pool: pg.Pool }
const active: Active[] = []

afterEach(async () => {
  for (const resource of active.splice(0)) {
    await resource.pool.end()
    await resource.schema.cleanup()
  }
})

async function setup() {
  if (!database.ok) throw new Error('A safe PostgreSQL test database is required.')
  const schema = await createIsolatedSchema(database.url)
  const pool = new pg.Pool({ connectionString: schema.url, max: 8 })
  await runMigrations(pool, migrations.slice(0, 9))

  const firmId = randomUUID()
  const otherFirmId = randomUUID()
  const userId = randomUUID()
  const otherUserId = randomUUID()
  const companyId = randomUUID()
  const otherCompanyId = randomUUID()
  const debitAccountId = randomUUID()
  const creditAccountId = randomUUID()
  const otherCompanyAccountId = randomUUID()
  const issuer = 'https://ledger-fixture.example'
  await pool.query('INSERT INTO firms(id,name,account_type) VALUES($1,$2,$3),($4,$5,$6)', [
    firmId, 'Fictional ledger firm', 'bookkeeper', otherFirmId, 'Other fictional firm', 'bookkeeper',
  ])
  await pool.query('INSERT INTO firm_users(id,oidc_issuer,oidc_subject) VALUES($1,$2,$3),($4,$2,$5)', [
    userId, issuer, randomUUID(), otherUserId, randomUUID(),
  ])
  await pool.query("INSERT INTO firm_memberships(firm_id,user_id,role,status) VALUES($1,$2,'owner','active'),($1,$3,'bookkeeper','active'),($4,$3,'owner','active')", [
    firmId, userId, otherUserId, otherFirmId,
  ])
  await pool.query('INSERT INTO firm_clients(id,firm_id,name) VALUES($1,$2,$3),($4,$2,$5)', [
    companyId, firmId, 'Fictional ledger company', otherCompanyId, 'Other fictional company',
  ])

  async function atomic<T>(work: (client: pg.PoolClient) => Promise<T>) {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }

  async function auditWith(
    client: pg.PoolClient,
    recordType: string,
    recordId: string,
    targetFirmId: string,
    targetCompanyId: string,
    actorId: string,
    action: string,
    previousVersion: number | null,
    resultingVersion: number,
  ) {
    await client.query(
      `INSERT INTO company_ledger_audit
       (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [randomUUID(), targetFirmId, targetCompanyId, recordType, recordId, actorId, action, previousVersion, resultingVersion],
    )
  }

  async function addPeriod(targetCompanyId: string, periodKey = '2025-01') {
    const periodStart = `${periodKey}-01`
    const periodEnd = new Date(Date.UTC(Number(periodKey.slice(0, 4)), Number(periodKey.slice(5, 7)), 0))
      .toISOString().slice(0, 10)
    await atomic(async (client) => {
      await client.query(
        `INSERT INTO company_accounting_periods
         (firm_id,company_id,period_key,period_start,period_end,updated_by)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [firmId, targetCompanyId, periodKey, periodStart, periodEnd, userId],
      )
      await auditWith(client, 'period', periodKey, firmId, targetCompanyId, userId, 'period.create', null, 1)
    })
  }

  async function addAccount(targetCompanyId: string, id: string, code: string, accountClass: string) {
    await atomic(async (client) => {
      await client.query(
        `INSERT INTO company_ledger_accounts
         (firm_id,company_id,id,code,name,account_class,created_by,updated_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$7)`,
        [firmId, targetCompanyId, id, code, `Fictional ${code}`, accountClass, userId],
      )
      await auditWith(client, 'account', id, firmId, targetCompanyId, userId, 'account.create', null, 1)
    })
  }

  await addPeriod(companyId)
  await addPeriod(otherCompanyId)
  await addAccount(companyId, debitAccountId, '1000', 'asset')
  await addAccount(companyId, creditAccountId, '3000', 'equity')
  await addAccount(otherCompanyId, otherCompanyAccountId, '1000', 'asset')

  const resource = { schema, pool }
  active.push(resource)
  return {
    ...resource, firmId, otherFirmId, userId, otherUserId, companyId, otherCompanyId,
    debitAccountId, creditAccountId, otherCompanyAccountId, atomic, auditWith,
  }
}

async function createDraft(
  fixture: Awaited<ReturnType<typeof setup>>,
  options: { companyId?: string; id?: string; memo?: string; reversalOf?: string; entryKind?: 'manual' | 'opening' } = {},
) {
  const id = options.id ?? randomUUID()
  await fixture.atomic(async (client) => {
    await client.query(
      `INSERT INTO company_journal_entries
       (firm_id,company_id,id,period_key,entry_date,memo,entry_kind,reversal_of_entry_id,created_by,updated_by)
       VALUES($1,$2,$3,'2025-01','2025-01-15',$4,$5,$6,$7,$7)`,
      [
        fixture.firmId, options.companyId ?? fixture.companyId, id, options.memo ?? 'Fictional journal',
        options.reversalOf ? 'reversal' : options.entryKind ?? 'manual', options.reversalOf ?? null, fixture.userId,
      ],
    )
    await fixture.auditWith(client, 'journal-entry', id, fixture.firmId, options.companyId ?? fixture.companyId, fixture.userId, 'journal.draft', null, 1)
  })
  return id
}

async function addLine(
  fixture: Awaited<ReturnType<typeof setup>>,
  entryId: string,
  lineNumber: number,
  accountId: string,
  debitCents: number,
  creditCents: number,
  companyId = fixture.companyId,
) {
  await fixture.atomic(async (client) => {
    const row = (await client.query<{ version: number }>(
      'SELECT version FROM company_journal_entries WHERE firm_id=$1 AND company_id=$2 AND id=$3 FOR UPDATE',
      [fixture.firmId, companyId, entryId],
    )).rows[0]
    if (!row) throw new Error('Fictional journal entry is missing.')
    await client.query(
      `UPDATE company_journal_entries SET updated_by=$3,version=version+1
       WHERE firm_id=$1 AND company_id=$2 AND id=$4`,
      [fixture.firmId, companyId, fixture.userId, entryId],
    )
    await client.query(
      `INSERT INTO company_journal_lines
       (firm_id,company_id,entry_id,line_id,line_number,account_id,debit_cents,credit_cents)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [fixture.firmId, companyId, entryId, randomUUID(), lineNumber, accountId, debitCents, creditCents],
    )
    await fixture.auditWith(client, 'journal-entry', entryId, fixture.firmId, companyId, fixture.userId, 'journal.update', row.version, row.version + 1)
  })
}

async function postJournal(fixture: Awaited<ReturnType<typeof setup>>, entryId: string) {
  await fixture.atomic(async (client) => {
    const row = (await client.query<{ version: number }>(
      'SELECT version FROM company_journal_entries WHERE firm_id=$1 AND company_id=$2 AND id=$3 FOR UPDATE',
      [fixture.firmId, fixture.companyId, entryId],
    )).rows[0]
    if (!row) throw new Error('Fictional journal entry is missing.')
    await client.query(
      `UPDATE company_journal_entries SET status='posted',posted_by=$3,updated_by=$3,version=version+1
       WHERE firm_id=$1 AND company_id=$2 AND id=$4 AND version=$5`,
      [fixture.firmId, fixture.companyId, fixture.userId, entryId, row.version],
    )
    await fixture.auditWith(client, 'journal-entry', entryId, fixture.firmId, fixture.companyId, fixture.userId, 'journal.post', row.version, row.version + 1)
  })
}

describe.skipIf(!database.ok)('PostgreSQL company ledger schema', () => {
  it('keeps company ownership composite and rejects a line referencing another company account', async () => {
    const fixture = await setup()
    const entryId = await createDraft(fixture)
    await expect(addLine(fixture, entryId, 1, fixture.otherCompanyAccountId, 100, 0))
      .rejects.toMatchObject({ code: '23503' })
    expect((await fixture.pool.query(
      'SELECT count(*)::int AS count FROM company_journal_lines WHERE firm_id=$1 AND company_id=$2',
      [fixture.firmId, fixture.companyId],
    )).rows[0].count).toBe(0)
  })

  it('requires balanced posted journals and enforces the approved maximum total', async () => {
    const fixture = await setup()
    const unbalanced = await createDraft(fixture)
    await addLine(fixture, unbalanced, 1, fixture.debitAccountId, 100, 0)
    await addLine(fixture, unbalanced, 2, fixture.creditAccountId, 99, 0)
    await expect(postJournal(fixture, unbalanced)).rejects.toMatchObject({ code: '23514' })
    expect((await fixture.pool.query('SELECT status FROM company_journal_entries WHERE id=$1', [unbalanced])).rows[0].status).toBe('draft')

    const tooLarge = await createDraft(fixture)
    await addLine(fixture, tooLarge, 1, fixture.debitAccountId, 60000000000, 0)
    await addLine(fixture, tooLarge, 2, fixture.debitAccountId, 50000000000, 0)
    await addLine(fixture, tooLarge, 3, fixture.creditAccountId, 0, 60000000000)
    await addLine(fixture, tooLarge, 4, fixture.creditAccountId, 0, 50000000000)
    await expect(postJournal(fixture, tooLarge)).rejects.toMatchObject({ code: '23514' })
  })

  it('posts balanced journals and rejects subsequent header or line mutation', async () => {
    const fixture = await setup()
    const entryId = await createDraft(fixture)
    await addLine(fixture, entryId, 1, fixture.debitAccountId, 5000, 0)
    await addLine(fixture, entryId, 2, fixture.creditAccountId, 0, 5000)
    await postJournal(fixture, entryId)

    await expect(fixture.pool.query(
      `UPDATE company_journal_entries SET memo='altered',version=version+1
       WHERE firm_id=$1 AND company_id=$2 AND id=$3`,
      [fixture.firmId, fixture.companyId, entryId],
    )).rejects.toMatchObject({ code: '55000' })
    await expect(fixture.pool.query(
      'DELETE FROM company_journal_lines WHERE firm_id=$1 AND company_id=$2 AND entry_id=$3',
      [fixture.firmId, fixture.companyId, entryId],
    )).rejects.toMatchObject({ code: '55000' })
  })

  it('serializes competing optimistic versions and rejects the stale update', async () => {
    const fixture = await setup()
    const first = await fixture.pool.connect()
    const second = await fixture.pool.connect()
    try {
      await first.query('BEGIN')
      await first.query(
        `UPDATE company_ledger_accounts SET name='Updated fictional account',updated_by=$3,version=version+1
         WHERE firm_id=$1 AND company_id=$2 AND id=$4 AND version=1`,
        [fixture.firmId, fixture.companyId, fixture.userId, fixture.debitAccountId],
      )
      await first.query(
        `INSERT INTO company_ledger_audit
         (id,firm_id,company_id,record_type,record_id,actor_id,action,previous_version,resulting_version)
         VALUES($1,$2,$3,'account',$4,$5,'account.update',1,2)`,
        [randomUUID(), fixture.firmId, fixture.companyId, fixture.debitAccountId, fixture.userId],
      )
      const staleUpdate = second.query(
        `UPDATE company_ledger_accounts SET name='Stale update',updated_by=$3,version=version+1
         WHERE firm_id=$1 AND company_id=$2 AND id=$4 AND version=1`,
        [fixture.firmId, fixture.companyId, fixture.userId, fixture.debitAccountId],
      )
      await first.query('COMMIT')
      expect((await staleUpdate).rowCount).toBe(0)
    } finally {
      await first.query('ROLLBACK').catch(() => undefined)
      first.release()
      second.release()
    }
    expect((await fixture.pool.query(
      'SELECT version,name FROM company_ledger_accounts WHERE id=$1',
      [fixture.debitAccountId],
    )).rows[0]).toMatchObject({ version: 2, name: 'Updated fictional account' })
  })

  it('requires active owners or explicitly granted bookkeepers for ledger writes', async () => {
    const fixture = await setup()
    const accountId = randomUUID()
    await expect(fixture.atomic(async (client) => {
      await client.query(
        `INSERT INTO company_ledger_accounts
         (firm_id,company_id,id,code,name,account_class,created_by,updated_by)
         VALUES($1,$2,$3,'7000','Fictional unauthorized account','expense',$4,$4)`,
        [fixture.firmId, fixture.companyId, accountId, fixture.otherUserId],
      )
    })).rejects.toMatchObject({ code: '42501' })

    await fixture.pool.query(
      "INSERT INTO client_memberships(firm_id,client_id,user_id,status) VALUES($1,$2,$3,'active')",
      [fixture.firmId, fixture.companyId, fixture.otherUserId],
    )
    await fixture.atomic(async (client) => {
      await client.query(
        `INSERT INTO company_ledger_accounts
         (firm_id,company_id,id,code,name,account_class,created_by,updated_by)
         VALUES($1,$2,$3,'7000','Fictional granted account','expense',$4,$4)`,
        [fixture.firmId, fixture.companyId, accountId, fixture.otherUserId],
      )
      await fixture.auditWith(client, 'account', accountId, fixture.firmId, fixture.companyId, fixture.otherUserId, 'account.create', null, 1)
    })
    await fixture.pool.query(
      "UPDATE client_memberships SET status='revoked' WHERE firm_id=$1 AND client_id=$2 AND user_id=$3",
      [fixture.firmId, fixture.companyId, fixture.otherUserId],
    )
    await expect(fixture.atomic(async (client) => {
      await client.query(
        `UPDATE company_ledger_accounts SET name='Revoked fictional edit',updated_by=$4,version=version+1
         WHERE firm_id=$1 AND company_id=$2 AND id=$3 AND version=1`,
        [fixture.firmId, fixture.companyId, accountId, fixture.otherUserId],
      )
    })).rejects.toMatchObject({ code: '42501' })
  })

  it('rolls back a ledger mutation if its atomic audit row is missing', async () => {
    const fixture = await setup()
    const id = randomUUID()
    const client = await fixture.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO company_ledger_accounts
         (firm_id,company_id,id,code,name,account_class,created_by,updated_by)
         VALUES($1,$2,$3,'9999','Unaudited fictional account','expense',$4,$4)`,
        [fixture.firmId, fixture.companyId, id, fixture.userId],
      )
      await expect(client.query('COMMIT')).rejects.toMatchObject({ code: '23514' })
      await client.query('ROLLBACK')
    } finally {
      client.release()
    }
    expect((await fixture.pool.query('SELECT 1 FROM company_ledger_accounts WHERE id=$1', [id])).rowCount).toBe(0)
  })

  it('keeps audit append-only and prohibits hard deletion of ledger records', async () => {
    const fixture = await setup()
    const auditId = (await fixture.pool.query(
      `SELECT id FROM company_ledger_audit
       WHERE firm_id=$1 AND company_id=$2 AND record_type='account' AND record_id=$3`,
      [fixture.firmId, fixture.companyId, fixture.debitAccountId],
    )).rows[0].id
    await expect(fixture.pool.query('DELETE FROM company_ledger_accounts WHERE id=$1', [fixture.debitAccountId]))
      .rejects.toMatchObject({ code: '55000' })
    await expect(fixture.pool.query('UPDATE company_ledger_audit SET action=$2 WHERE id=$1', [auditId, 'altered']))
      .rejects.toMatchObject({ code: '55000' })
    await expect(fixture.pool.query('TRUNCATE company_ledger_audit')).rejects.toMatchObject({ code: '55000' })
    await expect(fixture.pool.query('TRUNCATE company_ledger_settings')).rejects.toMatchObject({ code: '55000' })
  })

  it('blocks period close while drafts remain and requires reasons and owner approval to reopen', async () => {
    const fixture = await setup()
    const entryId = await createDraft(fixture)
    await expect(fixture.atomic(async (client) => {
      await client.query(
        `UPDATE company_accounting_periods SET status='closed',transition_reason='Month-end close',
         updated_by=$3,version=version+1 WHERE firm_id=$1 AND company_id=$2 AND period_key='2025-01'`,
        [fixture.firmId, fixture.companyId, fixture.userId],
      )
    })).rejects.toMatchObject({ code: '23514' })

    await fixture.atomic(async (client) => {
      await client.query(
        `UPDATE company_journal_entries SET status='deleted',deleted_by=$3,deleted_reason='Duplicate draft',
         updated_by=$3,version=version+1 WHERE firm_id=$1 AND company_id=$2 AND id=$4`,
        [fixture.firmId, fixture.companyId, fixture.userId, entryId],
      )
      await fixture.auditWith(client, 'journal-entry', entryId, fixture.firmId, fixture.companyId, fixture.userId, 'journal.delete', 1, 2)
      await client.query(
        `UPDATE company_accounting_periods SET status='closed',transition_reason='Month-end close',
         updated_by=$3,version=version+1 WHERE firm_id=$1 AND company_id=$2 AND period_key='2025-01'`,
        [fixture.firmId, fixture.companyId, fixture.userId],
      )
      await fixture.auditWith(client, 'period', '2025-01', fixture.firmId, fixture.companyId, fixture.userId, 'period.close', 1, 2)
    })
    await expect(fixture.atomic(async (client) => {
      await client.query(
        `UPDATE company_accounting_periods SET status='open',transition_reason='Reopen',
         updated_by=$3,version=version+1 WHERE firm_id=$1 AND company_id=$2 AND period_key='2025-01'`,
        [fixture.firmId, fixture.companyId, fixture.otherUserId],
      )
    })).rejects.toMatchObject({ code: '42501' })
    await fixture.atomic(async (client) => {
      await client.query(
        `UPDATE company_accounting_periods SET status='open',transition_reason='Correct month-end close',
         updated_by=$3,version=version+1 WHERE firm_id=$1 AND company_id=$2 AND period_key='2025-01'`,
        [fixture.firmId, fixture.companyId, fixture.userId],
      )
      await fixture.auditWith(client, 'period', '2025-01', fixture.firmId, fixture.companyId, fixture.userId, 'period.reopen', 2, 3)
    })
  })

  it('requires exact reversals and refuses writes after company archival', async () => {
    const fixture = await setup()
    const original = await createDraft(fixture)
    await addLine(fixture, original, 1, fixture.debitAccountId, 250, 0)
    await addLine(fixture, original, 2, fixture.creditAccountId, 0, 250)
    await postJournal(fixture, original)

    const reversal = await createDraft(fixture, { reversalOf: original })
    await addLine(fixture, reversal, 1, fixture.debitAccountId, 249, 0)
    await addLine(fixture, reversal, 2, fixture.creditAccountId, 0, 249)
    await expect(postJournal(fixture, reversal)).rejects.toMatchObject({ code: '23514' })
    await fixture.atomic(async (client) => {
      const current = (await client.query<{ version: number }>(
        'SELECT version FROM company_journal_entries WHERE id=$1 FOR UPDATE',
        [reversal],
      )).rows[0]
      if (!current) throw new Error('Fictional reversal is missing.')
      await client.query(
        `UPDATE company_journal_entries SET status='deleted',deleted_by=$3,deleted_reason='Incorrect reversal fixture',
         updated_by=$3,version=version+1 WHERE firm_id=$1 AND id=$2`,
        [fixture.firmId, reversal, fixture.userId],
      )
      await fixture.auditWith(client, 'journal-entry', reversal, fixture.firmId, fixture.companyId, fixture.userId, 'journal.delete', current.version, current.version + 1)
    })

    const validReversal = await createDraft(fixture, { reversalOf: original })
    await addLine(fixture, validReversal, 1, fixture.creditAccountId, 250, 0)
    await addLine(fixture, validReversal, 2, fixture.debitAccountId, 0, 250)
    await postJournal(fixture, validReversal)

    const opening = await createDraft(fixture, { entryKind: 'opening' })
    await addLine(fixture, opening, 1, fixture.debitAccountId, 500, 0)
    await addLine(fixture, opening, 2, fixture.creditAccountId, 0, 500)
    await expect(postJournal(fixture, opening)).rejects.toMatchObject({ code: '23514' })
    await fixture.atomic(async (client) => {
      const current = (await client.query<{ version: number }>(
        'SELECT version FROM company_journal_entries WHERE id=$1 FOR UPDATE',
        [opening],
      )).rows[0]
      if (!current) throw new Error('Fictional opening journal is missing.')
      await client.query(
        `UPDATE company_journal_entries SET opening_evidence_fingerprint=$3,opening_approved_by=$4,
         opening_approved_at=now(),updated_by=$4,version=version+1 WHERE firm_id=$1 AND id=$2`,
        [fixture.firmId, opening, 'a'.repeat(64), fixture.userId],
      )
      await fixture.auditWith(client, 'journal-entry', opening, fixture.firmId, fixture.companyId, fixture.userId, 'journal.update', current.version, current.version + 1)
    })
    await postJournal(fixture, opening)

    await fixture.pool.query('UPDATE firm_clients SET archived=true WHERE firm_id=$1 AND id=$2', [fixture.firmId, fixture.companyId])
    await expect(fixture.pool.query(
      `UPDATE company_ledger_accounts SET name='Archived edit',updated_by=$3,version=version+1
       WHERE firm_id=$1 AND company_id=$2 AND id=$4`,
      [fixture.firmId, fixture.companyId, fixture.userId, fixture.debitAccountId],
    )).rejects.toMatchObject({ code: '23514' })
  })
})
