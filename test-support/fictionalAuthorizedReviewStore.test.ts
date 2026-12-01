import { describe, expect, it } from 'vitest'
import type { AuthenticatedActor } from '../shared/authorizedReviewStore.js'
import type { FindingDecisionCommand } from '../shared/accountingWorkflowContracts.js'
import { createFictionalReviewStore } from './fictionalAuthorizedReviewStore.js'

function setup() {
  const fixture = createFictionalReviewStore()
  const { firmId, companyId, recordId } = fixture.fixture
  const scope = { firmId, companyId }
  const actor = fixture.issue('fictional-user')
  fixture.grant('fictional-user', companyId, ['read', 'write'])
  const command: FindingDecisionCommand = {
    kind: 'review.decide', recordId, expectedVersion: 1, decision: 'dismissed',
    expectedEvidenceFingerprint: 'fictional-evidence', reason: 'Reviewed fictional evidence',
  }
  return { ...fixture, actor, scope, command }
}

describe('fictional authorized review storage', () => {
  it('records complete immutable scoped audit history for each successful version', async () => {
    const f = setup()
    const first = await f.store.decide(f.actor, f.scope, f.command)
    expect(first.record).toMatchObject({ firmId: f.scope.firmId, companyId: f.scope.companyId, id: f.command.recordId, version: 2, decision: 'dismissed' })
    expect(first.audit).toMatchObject({
      firmId: f.scope.firmId, companyId: f.scope.companyId, recordId: f.command.recordId,
      actorId: 'fictional-user', action: 'review.decide', previousVersion: 1, resultingVersion: 2,
      evidenceFingerprint: 'fictional-evidence', previousDecision: 'open', decision: 'dismissed', reason: 'Reviewed fictional evidence',
    })
    expect(first.audit.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(Number.isFinite(Date.parse(first.audit.at))).toBe(true)
    first.record.decision = 'open'
    first.audit.reason = 'tampered'
    await f.store.decide(f.actor, f.scope, { ...f.command, expectedVersion: 2, decision: 'reopened', reason: undefined })
    const saved = await f.store.read(f.actor, f.scope, f.command.recordId)
    expect(saved.record).toMatchObject({ version: 3, decision: 'reopened' })
    expect(saved.audit).toHaveLength(2)
    expect(saved.audit[0].reason).toBe('Reviewed fictional evidence')
    saved.audit[0].reason = 'altered'
    expect((await f.store.read(f.actor, f.scope, f.command.recordId)).audit[0].reason).toBe('Reviewed fictional evidence')
  })

  it('rejects missing, forged, revoked and insufficient permissions', async () => {
    const f = setup()
    const absent = f.issue('no-access')
    await expect(f.store.decide(absent, f.scope, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.store.read({} as AuthenticatedActor, f.scope, f.command.recordId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    f.grant('reader', f.scope.companyId, ['read'])
    const reader = f.issue('reader')
    await expect(f.store.read(reader, f.scope, f.command.recordId)).resolves.toBeDefined()
    await expect(f.store.decide(reader, f.scope, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    f.revoke('fictional-user', f.scope.companyId)
    await expect(f.store.decide(f.actor, f.scope, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.store.read(f.actor, f.scope, f.command.recordId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('enforces firm and company isolation even when the actor can access both', async () => {
    const f = setup()
    const otherScope = { firmId: f.scope.firmId, companyId: f.fixture.otherCompanyId }
    await expect(f.store.read(f.actor, otherScope, f.fixture.otherRecordId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    f.grant('fictional-user', otherScope.companyId, ['read', 'write'])
    await expect(f.store.decide(f.actor, otherScope, f.command)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(f.store.read(f.actor, { ...f.scope, firmId: 'other-firm' }, f.command.recordId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect((await f.store.read(f.actor, f.scope, f.command.recordId)).audit).toEqual([])
  })

  it('denies archived-company writes while preserving authorized reads', async () => {
    const f = setup()
    f.archive(f.scope.companyId)
    await expect(f.store.decide(f.actor, f.scope, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect((await f.store.read(f.actor, f.scope, f.command.recordId)).record.version).toBe(1)
  })

  it('accepts exactly one concurrent write for the same expected version', async () => {
    const f = setup()
    const result = await Promise.allSettled([f.store.decide(f.actor, f.scope, f.command), f.store.decide(f.actor, f.scope, f.command)])
    expect(result.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    const failure = result.find((item) => item.status === 'rejected')
    expect(failure).toMatchObject({ reason: { code: 'CONFLICT' } })
    expect((await f.store.read(f.actor, f.scope, f.command.recordId)).audit).toHaveLength(1)
  })

  it('rolls back both record and audit if audit creation fails', async () => {
    const f = setup()
    f.failNextAudit()
    await expect(f.store.decide(f.actor, f.scope, f.command)).rejects.toMatchObject({ code: 'STORAGE_FAILURE' })
    const saved = await f.store.read(f.actor, f.scope, f.command.recordId)
    expect(saved.record).toMatchObject({ version: 1, decision: 'open' })
    expect(saved.audit).toEqual([])
    await expect(f.store.decide(f.actor, f.scope, f.command)).resolves.toMatchObject({ record: { version: 2 } })
  })

  it('rejects invalid input and stale evidence without changes', async () => {
    const f = setup()
    for (const command of [
      { ...f.command, expectedVersion: 0 },
      { ...f.command, reason: '  ' },
      { ...f.command, expectedEvidenceFingerprint: 'stale' },
      { ...f.command, expectedVersion: 9 },
      { ...f.command, decision: 'resolved' },
    ]) await expect(f.store.decide(f.actor, f.scope, command as FindingDecisionCommand)).rejects.toBeDefined()
    const saved = await f.store.read(f.actor, f.scope, f.command.recordId)
    expect(saved.record.version).toBe(1)
    expect(saved.audit).toEqual([])
  })
})
