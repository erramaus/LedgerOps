import { isValidIsoDate } from './period.js'

export type JournalAuditCursor = { timestamp: string; id: string; source: 'journal' | 'validation' }

export function validJournalAuditCursor(value: unknown): value is JournalAuditCursor {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const cursor = value as Record<string, unknown>
  if (Object.keys(cursor).length !== 3 || typeof cursor.timestamp !== 'string'
    || typeof cursor.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor.id)
    || (cursor.source !== 'journal' && cursor.source !== 'validation')) return false
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/.exec(cursor.timestamp)
  return Boolean(match && isValidIsoDate(match[1]) && Number(match[2]) < 24 && Number(match[3]) < 60 && Number(match[4]) < 60)
}
