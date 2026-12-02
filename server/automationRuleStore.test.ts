import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { DEMO_CLIENT_ID } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS } from '../shared/demoCompanyBooks.js'
import { PostgresAutomationRuleStore, type AutomationRuleInput } from './automationRuleStore.js'
import { runMigrations } from './migrations.js'
import { createIsolatedSchema, decideFromEnvironment, type IsolatedSchema } from './testDatabase.js'

const database = decideFromEnvironment()
const active: Array<{ schema: IsolatedSchema; pool: pg.Pool; stores: PostgresAutomationRuleStore[] }> = []
const input: AutomationRuleInput = { name: 'Cafe', enabled: true, priority: 1, payeeContains: 'Cafe', transactionKind: 'Expense', category: 'Meals', reviewPriority: 'High' }

afterEach(async () => {
  for (const item of active.splice(0)) {
    for (const store of item.stores) await store.close()
    await item.pool.end()
    await item.schema.cleanup()
  }
})

describe.skipIf(!database.ok)('PostgreSQL automation rule storage', () => {
  it('migrates, seeds once, persists scoped rules and guards immutable activity', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const stores: PostgresAutomationRuleStore[] = []
    active.push({ schema, pool, stores })
    expect(await runMigrations(pool)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    const first = new PostgresAutomationRuleStore(schema.url)
    stores.push(first)
    await Promise.all([first.seedDemo(), first.seedDemo()])
    const scope = { source: 'demo' as const, clientId: DEMO_CLIENT_ID }
    const seeds = await first.list(scope)
    expect(seeds).toHaveLength(3)
    await first.change(scope, seeds[0].id, 1, { kind: 'delete' }, {})
    await first.seedDemo()
    expect(await first.list(scope)).toHaveLength(2)
    const created = await first.create(scope, input, { actorId: 'test-actor' })
    const event = { kind: 'suggestion-generated' as const, summary: 'Suggestion', referenceId: 'test-reference' }
    const duplicateEvents = await Promise.all([first.recordActivity(scope, event, {}), first.recordActivity(scope, event, {})])
    expect(duplicateEvents[0].id).toBe(duplicateEvents[1].id)
    const race = await Promise.all([
      first.change(scope, created.id, 1, { kind: 'enable', enabled: false }, {}),
      first.change(scope, created.id, 1, { kind: 'delete' }, {}),
    ])
    expect(race.filter(Boolean)).toHaveLength(1)
    const restarted = new PostgresAutomationRuleStore(schema.url)
    stores.push(restarted)
    await restarted.seedDemo()
    expect((await restarted.list(scope)).some((rule) => rule.id === seeds[0].id)).toBe(false)
    expect((await restarted.list(scope)).filter((rule) => rule.id !== created.id)).toHaveLength(2)
    expect((await restarted.history(scope)).filter((event) => event.ruleId === created.id)).toHaveLength(2)
    expect((await restarted.history({ source: 'demo', clientId: ADDITIONAL_DEMO_CLIENT_IDS[0] })).some((event) => event.ruleId === created.id)).toBe(false)
    expect(await restarted.change({ source: 'quickbooks', clientId: 'quickbooks-sandbox' }, created.id, 2, { kind: 'delete' }, {})).toBeNull()
    const before = await pool.query('SELECT * FROM automation_rule_activity ORDER BY id')
    await expect(pool.query('UPDATE automation_rule_activity SET kind = $1 WHERE rule_id = $2', ['rule-updated', created.id])).rejects.toThrow(/append-only/)
    await expect(pool.query('DELETE FROM automation_rule_activity WHERE rule_id = $1', [created.id])).rejects.toThrow(/append-only/)
    await expect(pool.query('TRUNCATE automation_rule_activity')).rejects.toThrow(/append-only/)
    expect((await pool.query('SELECT * FROM automation_rule_activity ORDER BY id')).rows).toEqual(before.rows)
  })

  it('refuses pre-existing incompatible automation tables without changing them', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    active.push({ schema, pool, stores: [] })
    await pool.query('CREATE TABLE automation_rules (id text PRIMARY KEY)')
    await pool.query("INSERT INTO automation_rules VALUES ('keep')")
    await expect(runMigrations(pool)).rejects.toThrow(/automation schema is incompatible/)
    expect((await pool.query('SELECT id FROM automation_rules')).rows).toEqual([{ id: 'keep' }])
    expect(await schema.ownTables()).toEqual(['automation_rules'])
  })

  it('rolls back a rule write if its activity cannot be recorded', async () => {
    if (!database.ok) throw new Error('A safe test database is required.')
    const schema = await createIsolatedSchema(database.url)
    const pool = new pg.Pool({ connectionString: schema.url, max: 1 })
    const stores: PostgresAutomationRuleStore[] = []
    active.push({ schema, pool, stores })
    await runMigrations(pool)
    const store = new PostgresAutomationRuleStore(schema.url)
    stores.push(store)
    const scope = { source: 'demo' as const, clientId: DEMO_CLIENT_ID }
    const rule = await store.create(scope, input, {})
    await pool.query(`CREATE FUNCTION reject_automation_insert() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'test rejection'; END; $$`)
    await pool.query(`CREATE TRIGGER reject_automation_insert BEFORE INSERT ON automation_rule_activity
      FOR EACH ROW EXECUTE FUNCTION reject_automation_insert()`)
    await expect(store.change(scope, rule.id, 1, { kind: 'enable', enabled: false }, {})).rejects.toThrow('test rejection')
    expect((await store.list(scope))[0]).toMatchObject({ version: 1, enabled: true })
    expect(await store.history(scope)).toHaveLength(1)
  })
})
