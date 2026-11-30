import crypto from 'node:crypto'
import pg from 'pg'
import { DEMO_CLIENT_ID } from '../shared/demoBooks.js'
import { ADDITIONAL_DEMO_CLIENT_IDS, getAdditionalDemoCompany } from '../shared/demoCompanyBooks.js'

export type AutomationSource = 'demo' | 'quickbooks'
export type AutomationRuleInput = {
  name: string
  enabled: boolean
  priority: number
  payeeContains?: string
  descriptionContains?: string
  minAmountCents?: number
  maxAmountCents?: number
  transactionKind: 'Any' | 'Expense' | 'Deposit'
  category: string
  memo?: string
  reviewPriority: 'High' | 'Medium' | 'Low'
}
export type AutomationRule = AutomationRuleInput & {
  id: string
  source: AutomationSource
  clientId: string
  version: number
  createdAt: string
  updatedAt: string
}
export type AutomationActivity = {
  id: string
  source: AutomationSource
  clientId: string
  ruleId?: string
  version?: number
  kind: 'rule-created' | 'rule-updated' | 'rule-enabled' | 'rule-disabled' | 'rule-deleted' | AutomationEventInput['kind']
  snapshot?: AutomationRule
  summary: string
  detail?: string
  referenceId?: string
  actorId?: string
  actor?: string
  at: string
}
export type Actor = { actorId?: string; actor?: string }
export type AutomationEventInput = {
  kind: 'suggestion-generated' | 'suggestion-accepted' | 'suggestion-rejected' | 'recurring-confirmed' | 'recurring-dismissed'
  summary: string
  detail?: string
  referenceId?: string
}
type Scope = { source: AutomationSource; clientId: string }
export type RuleChange =
  | { kind: 'update'; input: AutomationRuleInput }
  | { kind: 'enable'; enabled: boolean }
  | { kind: 'delete' }

export interface AutomationRuleStore {
  readonly durable: boolean
  seedDemo(): Promise<void>
  list(scope: Scope): Promise<AutomationRule[]>
  history(scope: Scope): Promise<AutomationActivity[]>
  recordActivity(scope: Scope, input: AutomationEventInput, actor: Actor): Promise<AutomationActivity>
  create(scope: Scope, input: AutomationRuleInput, actor: Actor): Promise<AutomationRule>
  change(scope: Scope, id: string, version: number, change: RuleChange, actor: Actor): Promise<AutomationRule | null>
}

function starterRules(clientId: string): AutomationRuleInput[] {
  const base = { enabled: true, transactionKind: 'Expense' as const }
  if (clientId === DEMO_CLIENT_ID) return [
    { ...base, name: 'Home Depot materials', priority: 1, payeeContains: 'Home Depot', descriptionContains: 'pipe', category: 'Materials', reviewPriority: 'High' },
    { ...base, name: 'Amazon office supplies', priority: 2, payeeContains: 'Amazon', descriptionContains: 'office', category: 'Office Supplies', reviewPriority: 'Medium' },
    { ...base, name: 'Adobe subscription', priority: 3, payeeContains: 'Adobe', minAmountCents: 5500, maxAmountCents: 6500, category: 'Software', memo: 'Creative Cloud subscription', reviewPriority: 'Low' },
  ]
  const category = (id: string, fallback: string) => getAdditionalDemoCompany(clientId)?.ledger.accounts.find((account) => account.id === id)?.name ?? fallback
  return [
    { ...base, name: 'Recurring supplies vendor', priority: 2, descriptionContains: 'supply', category: category('supplies', 'Supplies'), reviewPriority: 'Medium' },
    { ...base, name: 'Utilities and internet', priority: 3, descriptionContains: 'utility', minAmountCents: 2000, category: category('utilities', 'Utilities'), reviewPriority: 'Low' },
    { ...base, name: 'Software subscription', priority: 4, descriptionContains: 'software', minAmountCents: 2000, category: category('software', 'Software and Subscriptions'), reviewPriority: 'Low' },
  ]
}

const demoClients = [DEMO_CLIENT_ID, ...ADDITIONAL_DEMO_CLIENT_IDS]
const sameScope = (item: Scope, scope: Scope) => item.source === scope.source && item.clientId === scope.clientId
const now = () => new Date().toISOString()
const makeRule = (scope: Scope, input: AutomationRuleInput): AutomationRule => {
  const time = now()
  return { ...input, ...scope, id: crypto.randomUUID(), version: 1, createdAt: time, updatedAt: time }
}
const makeActivity = (rule: AutomationRule, kind: AutomationActivity['kind'], actor: Actor): AutomationActivity => ({
  id: crypto.randomUUID(), source: rule.source, clientId: rule.clientId, ruleId: rule.id,
  version: rule.version, kind, snapshot: rule, summary: `${kind}: ${rule.name}`, ...actor, at: rule.updatedAt,
})
const makeEvent = (scope: Scope, input: AutomationEventInput, actor: Actor): AutomationActivity => ({
  ...scope, ...input, ...actor, id: crypto.randomUUID(), at: now(),
})
function changedRule(rule: AutomationRule, change: RuleChange): { rule: AutomationRule; kind: AutomationActivity['kind'] } {
  const input = change.kind === 'update' ? change.input : change.kind === 'enable' ? { ...rule, enabled: change.enabled } : rule
  return {
    rule: { ...rule, ...input, id: rule.id, source: rule.source, clientId: rule.clientId, createdAt: rule.createdAt, version: rule.version + 1, updatedAt: now() },
    kind: change.kind === 'delete' ? 'rule-deleted' : change.kind === 'update' ? 'rule-updated' : change.enabled ? 'rule-enabled' : 'rule-disabled',
  }
}

export class MemoryAutomationRuleStore implements AutomationRuleStore {
  readonly durable = false
  private rules: AutomationRule[] = []
  private events: AutomationActivity[] = []
  private seeded = new Set<string>()

  constructor() { this.seed() }
  async seedDemo() { this.seed() }
  private seed() {
    for (const clientId of demoClients) {
      if (this.seeded.has(clientId)) continue
      const scope: Scope = { source: 'demo', clientId }
      for (const input of starterRules(clientId)) {
        const rule = makeRule(scope, input)
        this.rules.push(rule)
        this.events.push(makeActivity(rule, 'rule-created', { actor: 'Demo starter rules' }))
      }
      this.seeded.add(clientId)
    }
  }
  async list(scope: Scope) { return structuredClone(this.rules.filter((rule) => sameScope(rule, scope)).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))) }
  async history(scope: Scope) { return structuredClone(this.events.filter((event) => sameScope(event, scope)).reverse()) }
  async recordActivity(scope: Scope, input: AutomationEventInput, actor: Actor) {
    const existing = input.referenceId && this.events.find((event) => sameScope(event, scope) && event.kind === input.kind && event.referenceId === input.referenceId)
    if (existing) return structuredClone(existing)
    const event = makeEvent(scope, input, actor)
    this.events.push(structuredClone(event))
    return structuredClone(event)
  }
  async create(scope: Scope, input: AutomationRuleInput, actor: Actor) {
    const rule = makeRule(scope, input)
    this.rules.push(structuredClone(rule))
    this.events.push(structuredClone(makeActivity(rule, 'rule-created', actor)))
    return structuredClone(rule)
  }
  async change(scope: Scope, id: string, version: number, change: RuleChange, actor: Actor) {
    const index = this.rules.findIndex((rule) => sameScope(rule, scope) && rule.id === id && rule.version === version)
    if (index < 0) return null
    const result = changedRule(this.rules[index], change)
    if (change.kind === 'delete') this.rules.splice(index, 1)
    else this.rules[index] = structuredClone(result.rule)
    this.events.push(structuredClone(makeActivity(result.rule, result.kind, actor)))
    return structuredClone(result.rule)
  }
}

type RuleRow = { id: string; source: AutomationSource; client_id: string; enabled: boolean; priority: number; version: number; data: AutomationRuleInput; created_at: Date; updated_at: Date }
type ActivityRow = { id: string; source: AutomationSource; client_id: string; rule_id: string | null; version: number | null; kind: AutomationActivity['kind']; snapshot: AutomationRule | null; summary: string; detail: string | null; reference_id: string | null; actor_id: string | null; actor_label: string | null; created_at: Date }
const fromRow = (row: RuleRow): AutomationRule => ({
  ...row.data, id: row.id, source: row.source, clientId: row.client_id, enabled: row.enabled,
  priority: row.priority, version: row.version, createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
})
const activityFromRow = (row: ActivityRow): AutomationActivity => ({
  id: row.id, source: row.source, clientId: row.client_id, ruleId: row.rule_id ?? undefined, version: row.version ?? undefined,
  kind: row.kind, snapshot: row.snapshot ?? undefined, summary: row.summary, detail: row.detail ?? undefined, referenceId: row.reference_id ?? undefined,
  actorId: row.actor_id ?? undefined, actor: row.actor_label ?? undefined, at: new Date(row.created_at).toISOString(),
})

export class PostgresAutomationRuleStore implements AutomationRuleStore {
  readonly durable = true
  private pool: pg.Pool
  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl })
    this.pool.on('error', (error) => console.error('[automation rules] idle connection error:', error.message))
  }
  private async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Automation write failed and rollback was not confirmed.') }
      throw error
    } finally { client.release() }
  }
  private async writeActivity(client: pg.PoolClient, event: AutomationActivity) {
    await client.query(
      `INSERT INTO automation_rule_activity (id,source,client_id,rule_id,version,kind,snapshot,summary,detail,reference_id,actor_id,actor_label,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [event.id, event.source, event.clientId, event.ruleId ?? null, event.version ?? null, event.kind,
        event.snapshot ? JSON.stringify(event.snapshot) : null, event.summary, event.detail ?? null, event.referenceId ?? null,
        event.actorId ?? null, event.actor ?? null, event.at],
    )
  }
  private async insert(client: pg.PoolClient, scope: Scope, input: AutomationRuleInput, actor: Actor) {
    const rule = makeRule(scope, input)
    await client.query(
      `INSERT INTO automation_rules (id,source,client_id,enabled,priority,version,data,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [rule.id, rule.source, rule.clientId, rule.enabled, rule.priority, rule.version, JSON.stringify(input), rule.createdAt, rule.updatedAt],
    )
    await this.writeActivity(client, makeActivity(rule, 'rule-created', actor))
    return rule
  }
  async seedDemo() {
    for (const clientId of demoClients) await this.transaction(async (client) => {
      const marker = await client.query('INSERT INTO automation_rule_seeds (client_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING client_id', [clientId])
      if (!marker.rowCount) return
      for (const input of starterRules(clientId)) await this.insert(client, { source: 'demo', clientId }, input, { actor: 'Demo starter rules' })
    })
  }
  async list(scope: Scope) {
    const result = await this.pool.query<RuleRow>('SELECT * FROM automation_rules WHERE source = $1 AND client_id = $2 ORDER BY priority, id', [scope.source, scope.clientId])
    return result.rows.map(fromRow)
  }
  async history(scope: Scope) {
    const result = await this.pool.query<ActivityRow>(
      'SELECT * FROM automation_rule_activity WHERE source = $1 AND client_id = $2 ORDER BY created_at DESC, version DESC NULLS LAST, id DESC', [scope.source, scope.clientId],
    )
    return result.rows.map(activityFromRow)
  }
  async recordActivity(scope: Scope, input: AutomationEventInput, actor: Actor) {
    return this.transaction(async (client) => {
      if (input.referenceId) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
          `${scope.source}:${scope.clientId}:${input.kind}`, input.referenceId,
        ])
        const existing = await client.query<ActivityRow>(
          'SELECT * FROM automation_rule_activity WHERE source=$1 AND client_id=$2 AND kind=$3 AND reference_id=$4 AND rule_id IS NULL',
          [scope.source, scope.clientId, input.kind, input.referenceId],
        )
        if (existing.rows[0]) return activityFromRow(existing.rows[0])
      }
      const event = makeEvent(scope, input, actor)
      await this.writeActivity(client, event)
      return event
    })
  }
  async create(scope: Scope, input: AutomationRuleInput, actor: Actor) {
    return this.transaction((client) => this.insert(client, scope, input, actor))
  }
  async change(scope: Scope, id: string, version: number, change: RuleChange, actor: Actor) {
    return this.transaction(async (client) => {
      const found = await client.query<RuleRow>(
        'SELECT * FROM automation_rules WHERE source = $1 AND client_id = $2 AND id = $3 AND version = $4 FOR UPDATE',
        [scope.source, scope.clientId, id, version],
      )
      if (!found.rows[0]) return null
      const result = changedRule(fromRow(found.rows[0]), change)
      if (change.kind === 'delete') await client.query('DELETE FROM automation_rules WHERE id = $1', [id])
      else await client.query('UPDATE automation_rules SET enabled=$2, priority=$3, version=$4, data=$5, updated_at=$6 WHERE id=$1', [
        id, result.rule.enabled, result.rule.priority, result.rule.version, JSON.stringify(result.rule), result.rule.updatedAt,
      ])
      await this.writeActivity(client, makeActivity(result.rule, result.kind, actor))
      return result.rule
    })
  }
  async close() { await this.pool.end() }
}
