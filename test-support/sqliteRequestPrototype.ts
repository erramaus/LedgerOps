import { randomUUID } from 'node:crypto'
import { realpathSync, lstatSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  text, validId, validateChange, validateContext, validateVersion,
  type CompanyContext, type FirmActivity, type FirmClientRequestStore,
  type FirmDocument, type FirmMessage, type FirmRequest, type FirmRequestChange,
  type FirmRequestDetails,
} from '../shared/firmClientRequests.js'

// These identities and grants are synthetic fixtures, not a device authorization.
export const prototypeContext: CompanyContext = {
  firmId: '00000000-0000-4000-8000-000000000001',
  clientId: '00000000-0000-4000-8000-000000000002',
  userId: '00000000-0000-4000-8000-000000000003',
}
export const prototypeOtherClient = '00000000-0000-4000-8000-000000000004'
export const prototypeOtherFirm = '00000000-0000-4000-8000-000000000005'
export const prototypeForeignClient = '00000000-0000-4000-8000-000000000006'

export class PrototypeAccessError extends Error {
  constructor() { super('Synthetic fixture access denied.') }
}

const schema = `
  CREATE TABLE companies (
    firm_id TEXT NOT NULL, client_id TEXT NOT NULL UNIQUE,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    PRIMARY KEY (firm_id, client_id)
  ) STRICT;
  CREATE TABLE firm_grants (
    firm_id TEXT NOT NULL, user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'bookkeeper', 'client_viewer')),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    PRIMARY KEY (firm_id, user_id)
  ) STRICT;
  CREATE TABLE client_grants (
    firm_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    PRIMARY KEY (firm_id, client_id, user_id),
    FOREIGN KEY (firm_id, client_id) REFERENCES companies (firm_id, client_id),
    FOREIGN KEY (firm_id, user_id) REFERENCES firm_grants (firm_id, user_id)
  ) STRICT;
  CREATE TABLE requests (
    firm_id TEXT NOT NULL, client_id TEXT NOT NULL, id TEXT NOT NULL PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (firm_id, client_id, id),
    FOREIGN KEY (firm_id, client_id) REFERENCES companies (firm_id, client_id)
  ) STRICT;
  CREATE TABLE documents (
    firm_id TEXT NOT NULL, client_id TEXT NOT NULL, request_id TEXT NOT NULL,
    id TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (firm_id, client_id, request_id, id), UNIQUE (request_id, version),
    FOREIGN KEY (firm_id, client_id, request_id) REFERENCES requests (firm_id, client_id, id)
  ) STRICT;
  CREATE TABLE messages (
    firm_id TEXT NOT NULL, client_id TEXT NOT NULL, request_id TEXT NOT NULL,
    id TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (firm_id, client_id, request_id, id), UNIQUE (request_id, version),
    FOREIGN KEY (firm_id, client_id, request_id) REFERENCES requests (firm_id, client_id, id)
  ) STRICT;
  CREATE TABLE message_documents (
    firm_id TEXT NOT NULL, client_id TEXT NOT NULL, request_id TEXT NOT NULL,
    message_id TEXT NOT NULL, document_id TEXT NOT NULL,
    PRIMARY KEY (message_id, document_id),
    FOREIGN KEY (firm_id, client_id, request_id, message_id) REFERENCES messages (firm_id, client_id, request_id, id),
    FOREIGN KEY (firm_id, client_id, request_id, document_id) REFERENCES documents (firm_id, client_id, request_id, id)
  ) STRICT;
  CREATE TABLE activity (
    firm_id TEXT NOT NULL, client_id TEXT NOT NULL, request_id TEXT NOT NULL,
    id TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (request_id, version),
    FOREIGN KEY (firm_id, client_id, request_id) REFERENCES requests (firm_id, client_id, id)
  ) STRICT;
`

function prototypePath(directory: string) {
  const root = realpathSync(tmpdir())
  const folder = realpathSync(directory)
  const path = relative(root, folder)
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error('Prototype database must be in a dedicated temporary directory.')
  }
  const appRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
  const insideApp = relative(appRoot, folder)
  if (!insideApp || (insideApp !== '..' && !insideApp.startsWith(`..${sep}`) && !isAbsolute(insideApp))) {
    throw new Error('Prototype database cannot be inside the application directory.')
  }
  const filename = 'ledgerops-synthetic-prototype.sqlite'
  const file = join(folder, filename)
  if (readdirSync(folder).includes(filename) && !lstatSync(file).isFile()) throw new Error('Prototype database must be a regular file.')
  return file
}

function payload<T>(row: Record<string, unknown> | undefined): T {
  if (!row || typeof row.payload !== 'string') throw new Error('Invalid prototype database record.')
  return JSON.parse(row.payload)
}

/** Test-only, unencrypted, fixture-authorized prototype. Never use for real data. */
export class SqliteRequestPrototype implements FirmClientRequestStore {
  readonly durable = true
  private readonly db: DatabaseSync
  constructor(directory: string) {
    this.db = new DatabaseSync(prototypePath(directory))
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
      this.transaction(true, () => {
        const row = this.db.prepare('PRAGMA user_version').get()
        if (!row || typeof row.user_version !== 'number') throw new Error('Cannot read prototype schema version.')
        if (row.user_version === 0) {
          this.db.exec(schema)
          const company = this.db.prepare('INSERT INTO companies (firm_id, client_id) VALUES (?, ?)')
          const firmGrant = this.db.prepare("INSERT INTO firm_grants VALUES (?, ?, 'owner', 1)")
          firmGrant.run(prototypeContext.firmId, prototypeContext.userId)
          firmGrant.run(prototypeOtherFirm, prototypeContext.userId)
          const grant = this.db.prepare('INSERT INTO client_grants VALUES (?, ?, ?, 1)')
          for (const [firm, client] of [
            [prototypeContext.firmId, prototypeContext.clientId],
            [prototypeContext.firmId, prototypeOtherClient],
            [prototypeOtherFirm, prototypeForeignClient],
          ]) {
            company.run(firm, client)
            grant.run(firm, client, prototypeContext.userId)
          }
          this.db.exec('PRAGMA user_version = 1')
        } else if (row.user_version !== 1) throw new Error('Unsupported prototype schema version.')
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  private transaction<T>(write: boolean, work: () => T): T {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Prototype transaction failed and rollback was not confirmed.')
      }
      throw error
    }
  }
  private access<T>(context: CompanyContext, write: boolean, work: () => T): T {
    validateContext(context)
    return this.transaction(write, () => {
      const grant = this.db.prepare(`SELECT f.role, c.archived FROM client_grants g
        JOIN firm_grants f ON f.firm_id=g.firm_id AND f.user_id=g.user_id
        JOIN companies c ON c.firm_id=g.firm_id AND c.client_id=g.client_id
        WHERE g.firm_id=? AND g.client_id=? AND g.user_id=? AND g.active=1 AND f.active=1`)
        .get(context.firmId, context.clientId, context.userId)
      if (!grant || (context.requireOwner && grant.role !== 'owner') ||
          (write && (grant.archived !== 0 || grant.role === 'client_viewer'))) throw new PrototypeAccessError()
      return work()
    })
  }
  private details(context: CompanyContext, request: FirmRequest): FirmRequestDetails {
    const args = [context.firmId, context.clientId, request.id]
    const records = <T>(table: 'documents' | 'messages' | 'activity'): T[] =>
      this.db.prepare(`SELECT payload FROM ${table} WHERE firm_id=? AND client_id=? AND request_id=? ORDER BY version,id`)
        .all(...args).map((row) => payload<T>(row))
    return { request, documents: records<FirmDocument>('documents'), messages: records<FirmMessage>('messages'), activity: records<FirmActivity>('activity') }
  }
  private find(context: CompanyContext, id: string): FirmRequest | null {
    const row = this.db.prepare('SELECT payload FROM requests WHERE firm_id=? AND client_id=? AND id=?')
      .get(context.firmId, context.clientId, id)
    return row ? payload<FirmRequest>(row) : null
  }
  private event(context: CompanyContext, request: FirmRequest, kind: FirmActivity['kind']) {
    const item: FirmActivity = { id: randomUUID(), requestId: request.id, requestVersion: request.version, kind, actorId: context.userId, snapshot: request, createdAt: request.updatedAt }
    this.db.prepare('INSERT INTO activity VALUES (?, ?, ?, ?, ?, ?)').run(context.firmId, context.clientId, request.id, item.id, request.version, JSON.stringify(item))
  }
  async list(context: CompanyContext) {
    return this.access(context, false, () => this.db.prepare('SELECT payload FROM requests WHERE firm_id=? AND client_id=? ORDER BY json_extract(payload, \'$.createdAt\'), id')
      .all(context.firmId, context.clientId).map((row) => payload<FirmRequest>(row)))
  }
  async get(context: CompanyContext, id: string) {
    validId(id)
    return this.access(context, false, () => {
      const request = this.find(context, id)
      return request ? this.details(context, request) : null
    })
  }
  async create(context: CompanyContext, question: string) {
    const value = text(question, 4000)
    return this.access(context, true, () => {
      const at = new Date().toISOString()
      const request: FirmRequest = { id: randomUUID(), firmId: context.firmId, clientId: context.clientId, question: value, status: 'Draft', version: 1, createdAt: at, updatedAt: at }
      this.db.prepare('INSERT INTO requests VALUES (?, ?, ?, ?, ?)').run(context.firmId, context.clientId, request.id, 1, JSON.stringify(request))
      this.event(context, request, 'created')
      return this.details(context, request)
    })
  }
  async change(context: CompanyContext, id: string, version: number, change: FirmRequestChange) {
    validId(id); validateVersion(version); validateChange(change)
    return this.access(context, true, () => {
      const request = this.find(context, id)
      if (!request || request.version !== version) return null
      if (change.kind === 'message-added') {
        const findDocument = this.db.prepare('SELECT id FROM documents WHERE firm_id=? AND client_id=? AND request_id=? AND id=?')
        if (change.documentIds.some((doc) => !findDocument.get(context.firmId, context.clientId, id, doc))) return null
      }
      request.version++
      request.updatedAt = new Date().toISOString()
      if (change.kind === 'status-changed') request.status = change.status
      this.db.prepare('UPDATE requests SET version=?, payload=? WHERE firm_id=? AND client_id=? AND id=?')
        .run(request.version, JSON.stringify(request), context.firmId, context.clientId, id)
      if (change.kind === 'document-added') {
        const document: FirmDocument = { id: randomUUID(), requestId: id, requestVersion: request.version, name: text(change.name, 500), type: change.type, date: change.date, createdAt: request.updatedAt }
        this.db.prepare('INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?)').run(context.firmId, context.clientId, id, document.id, request.version, JSON.stringify(document))
      }
      if (change.kind === 'message-added') {
        const message: FirmMessage = { id: randomUUID(), requestId: id, requestVersion: request.version, message: text(change.message, 4000), actorId: context.userId, documentIds: [...change.documentIds].sort(), createdAt: request.updatedAt }
        this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run(context.firmId, context.clientId, id, message.id, request.version, JSON.stringify(message))
        const link = this.db.prepare('INSERT INTO message_documents VALUES (?, ?, ?, ?, ?)')
        for (const documentId of message.documentIds) link.run(context.firmId, context.clientId, id, message.id, documentId)
      }
      this.event(context, request, change.kind)
      return this.details(context, request)
    })
  }
  async close() { this.db.close() }
}
