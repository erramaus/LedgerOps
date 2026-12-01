import { describe, expect, it } from 'vitest'
import { isFirmRequestId, isFirmRequestText, isFirmRequestVersion, isWritableFirmRequestStatus, text, validateChange, validateVersion } from './firmClientRequests.js'

describe('firm request shared business rules', () => {
  it('validates UUIDs, text and exact version boundaries', () => {
    expect(isFirmRequestId('00000000-0000-0000-0000-000000000000')).toBe(true)
    expect(isFirmRequestId('not-a-uuid')).toBe(false)
    expect(isFirmRequestText(' a ', 3)).toBe(true)
    expect(isFirmRequestText('   ', 3)).toBe(false)
    expect(isFirmRequestText('abcd', 3)).toBe(false)
    expect(text(' a ', 3)).toBe('a')
    for (const version of [0, -1, 1.5, 2147483647, NaN, Infinity]) {
      expect(isFirmRequestVersion(version)).toBe(false)
      expect(() => validateVersion(version)).toThrow('Invalid version')
    }
    expect(isFirmRequestVersion(1)).toBe(true)
    expect(isFirmRequestVersion(2147483646)).toBe(true)
  })
  it('allows supported status changes but never completion', () => {
    for (const status of ['Draft', 'Sent', 'Waiting for Client', 'Client Responded', 'Needs Follow-Up']) expect(isWritableFirmRequestStatus(status)).toBe(true)
    expect(isWritableFirmRequestStatus('Completed')).toBe(false)
    expect(isWritableFirmRequestStatus('Unknown')).toBe(false)
    expect(() => validateChange({ kind: 'status-changed', status: 'Completed' })).toThrow('completion')
  })
  it('validates message document references and document dates', () => {
    const id = '00000000-0000-0000-0000-000000000000'
    expect(() => validateChange({ kind: 'message-added', message: 'Hi', documentIds: [id] })).not.toThrow()
    expect(() => validateChange({ kind: 'message-added', message: 'Hi', documentIds: [id, id] })).toThrow('Invalid document IDs')
    expect(() => validateChange({ kind: 'message-added', message: 'Hi', documentIds: Array(21).fill(id) })).toThrow('Invalid document IDs')
    expect(() => validateChange({ kind: 'document-added', name: 'Receipt', type: 'Receipt', date: '2024-02-29' })).not.toThrow()
    expect(() => validateChange({ kind: 'document-added', name: 'Receipt', type: 'Receipt', date: '2026-02-29' })).toThrow('Invalid document metadata')
  })
})
