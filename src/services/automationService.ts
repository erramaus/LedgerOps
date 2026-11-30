import { apiFetch } from './apiClient'
import type { AutomationRule, AutomationSource } from './automationRules'
import type { AutomationAuditEvent } from './automationStore'

export type ServerAutomationRule = AutomationRule & { version: number }
export type AutomationRuleDraft = Omit<AutomationRule, 'id' | 'source' | 'clientId' | 'createdAt' | 'updatedAt'>
export type AutomationActivityInput = Pick<AutomationAuditEvent, 'summary' | 'detail' | 'referenceId'> & {
  kind: 'suggestion-generated' | 'suggestion-accepted' | 'suggestion-rejected' | 'recurring-confirmed' | 'recurring-dismissed'
}

export class AutomationApiError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}

type ResponseBody = { error?: string; durable?: boolean; rules?: ServerAutomationRule[]; rule?: ServerAutomationRule; activity?: AutomationAuditEvent[] | AutomationAuditEvent }
async function request(path: string, init?: RequestInit): Promise<ResponseBody> {
  const response = await apiFetch(path, init)
  let body: ResponseBody
  try { body = await response.json() as ResponseBody }
  catch { throw new AutomationApiError('The automation server returned an invalid response.', response.status) }
  if (!response.ok) throw new AutomationApiError(body.error || 'Automation request failed.', response.status)
  return body
}
const root = (source: AutomationSource, clientId: string) => `/api/automation/${source}/${encodeURIComponent(clientId)}`
const payload = (method: string, data: object): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
})
function confirmedRule(body: ResponseBody, source: AutomationSource, clientId: string, id?: string, version?: number): ServerAutomationRule {
  if (!body.rule || body.rule.source !== source || body.rule.clientId !== clientId || !body.rule.id
    || (id !== undefined && body.rule.id !== id)
    || !Number.isSafeInteger(body.rule.version) || body.rule.version < 1
    || (version !== undefined && body.rule.version !== version + 1) || typeof body.durable !== 'boolean') {
    throw new AutomationApiError('The server did not confirm the rule change.')
  }
  return body.rule
}
export const automationService = {
  async load(source: AutomationSource, clientId: string) {
    const base = root(source, clientId)
    const [rules, history] = await Promise.all([request(`${base}/rules`), request(`${base}/activity`)])
    if (!Array.isArray(rules.rules) || !Array.isArray(history.activity) || typeof rules.durable !== 'boolean'
      || rules.rules.some((rule) => rule.source !== source || rule.clientId !== clientId || !Number.isSafeInteger(rule.version) || rule.version < 1)
      || history.activity.some((event) => event.source !== source || event.clientId !== clientId)) {
      throw new AutomationApiError('The server returned invalid automation data.')
    }
    return { rules: rules.rules, activity: history.activity, durable: rules.durable }
  },
  async create(source: AutomationSource, clientId: string, draft: AutomationRuleDraft) {
    return confirmedRule(await request(`${root(source, clientId)}/rules`, payload('POST', draft)), source, clientId)
  },
  async update(source: AutomationSource, clientId: string, id: string, version: number, draft: AutomationRuleDraft) {
    return confirmedRule(await request(`${root(source, clientId)}/rules/${encodeURIComponent(id)}`, payload('PUT', { ...draft, expectedVersion: version })), source, clientId, id, version)
  },
  async toggle(source: AutomationSource, clientId: string, id: string, version: number, enabled: boolean) {
    return confirmedRule(await request(`${root(source, clientId)}/rules/${encodeURIComponent(id)}/enabled`, payload('PATCH', { enabled, expectedVersion: version })), source, clientId, id, version)
  },
  async remove(source: AutomationSource, clientId: string, id: string, version: number) {
    return confirmedRule(await request(`${root(source, clientId)}/rules/${encodeURIComponent(id)}`, payload('DELETE', { expectedVersion: version })), source, clientId, id, version)
  },
  async record(source: AutomationSource, clientId: string, event: AutomationActivityInput) {
    const result = await request(`${root(source, clientId)}/activity`, payload('POST', event))
    if (!result.activity || Array.isArray(result.activity) || result.activity.source !== source || result.activity.clientId !== clientId
      || typeof result.durable !== 'boolean') throw new AutomationApiError('The server did not confirm the activity.')
    return result.activity
  },
}
