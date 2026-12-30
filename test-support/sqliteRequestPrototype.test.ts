import { randomUUID } from 'node:crypto'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import type { CompanyContext, FirmClientRequestStore } from '../shared/firmClientRequests.js'

const [major, minor] = process.versions.node.split('.').map(Number)
const supported = major > 24 || (major === 24 && minor >= 15)
let api: typeof import('./sqliteRequestPrototype.js')
let Sqlite: typeof DatabaseSync
let directory: string
let stores: Array<InstanceType<typeof api.SqliteRequestPrototype>>

describe.skipIf(!supported)('synthetic SQLite request prototype (Node 24.15+)', () => {
  beforeEach(async () => {
    api = await import('./sqliteRequestPrototype.js')
    Sqlite = (await import('node:sqlite')).DatabaseSync
    directory = mkdtempSync(join(tmpdir(), 'ledgerops-synthetic-test-'))
    stores = []
  })
  afterEach(async () => {
    for (const store of stores) await store.close()
    rmSync(directory, { recursive: true })
  })
  function open() {
    const store = new api.SqliteRequestPrototype(directory)
    stores.push(store)
    return store
  }
  function database() {
    return new Sqlite(join(directory, 'ledgerops-synthetic-prototype.sqlite'))
  }
  it.each(['memory', 'sqlite'] as const)('matches shared versioned request behavior in %s', async (kind) => {
    let store: FirmClientRequestStore
    let context: CompanyContext
    if (kind === 'sqlite') {
      store = open()
      context = api.prototypeContext
    } else {
      const { MemoryFirmStore } = await import('../server/firmStore.js')
      const { MemoryFirmClientRequestStore } = await import('../server/firmClientRequestStore.js')
      const firms = new MemoryFirmStore()
      const firm = await firms.createFirm('Synthetic firm')
      const client = await firms.createClient(firm.id, 'Synthetic company')
      const user = await firms.createUser('https://example.test', 'synthetic-user')
      await firms.addFirmMember(firm.id, user.id, 'owner')
      await firms.addClientMember(firm.id, client.id, user.id)
      context = { firmId: firm.id, clientId: client.id, userId: user.id }
      store = new MemoryFirmClientRequestStore(firms)
    }
    const created = await store.create(context, ' Synthetic question ')
    expect(created.request).toMatchObject({ firmId: context.firmId, clientId: context.clientId, question: 'Synthetic question', status: 'Draft', version: 1 })
    const document = await store.change(context, created.request.id, 1, { kind: 'document-added', name: 'File', type: 'Receipt' })
    const message = await store.change(context, created.request.id, 2, { kind: 'message-added', message: 'Hello', documentIds: [document!.documents[0].id] })
    const changed = await store.change(context, created.request.id, 3, { kind: 'status-changed', status: 'Sent' })
    expect(message?.messages[0]).toMatchObject({ actorId: context.userId, documentIds: [document!.documents[0].id] })
    expect(changed?.activity.map((event) => [event.kind, event.requestVersion, event.snapshot.version])).toEqual([
      ['created', 1, 1], ['document-added', 2, 2], ['message-added', 3, 3], ['status-changed', 4, 4],
    ])
    expect(await store.change(context, created.request.id, 3, { kind: 'status-changed', status: 'Draft' })).toBeNull()
    await expect(store.change(context, created.request.id, 4, { kind: 'status-changed', status: 'Completed' })).rejects.toThrow('completion')
    expect(await store.get(context, created.request.id)).toEqual(changed)
    expect(await store.list(context)).toEqual([changed!.request])
  })
  it('persists stable records, documents, messages and activity across reopen', async () => {
    let store = open()
    const created = await store.create(api.prototypeContext, '  Synthetic question  ')
    const doc = await store.change(api.prototypeContext, created.request.id, 1, { kind: 'document-added', name: 'Synthetic document', type: 'Receipt' })
    const updated = await store.change(api.prototypeContext, created.request.id, 2, { kind: 'message-added', message: 'Synthetic message', documentIds: [doc!.documents[0].id] })
    expect(updated?.request.version).toBe(3)
    expect(updated?.activity.map((a) => a.requestVersion)).toEqual([1, 2, 3])
    expect(updated?.messages[0].documentIds).toEqual([doc!.documents[0].id])
    await store.close()
    stores.pop()
    store = open()
    expect(await store.get(api.prototypeContext, created.request.id)).toEqual(updated)
    expect(await store.list(api.prototypeContext)).toEqual([updated!.request])
  })
  it('isolates companies, rejects ungranted access and checks indirect IDs', async () => {
    const store = open()
    const first = await store.create(api.prototypeContext, 'First synthetic request')
    const doc = await store.change(api.prototypeContext, first.request.id, 1, { kind: 'document-added', name: 'File', type: 'Receipt' })
    const other = { ...api.prototypeContext, clientId: api.prototypeOtherClient }
    const foreign = { ...api.prototypeContext, firmId: api.prototypeOtherFirm, clientId: api.prototypeForeignClient }
    const second = await store.create(other, 'Second synthetic request')
    const message = await store.change(other, second.request.id, 1, { kind: 'message-added', message: 'Hello', documentIds: [] })
    expect(await store.get(other, first.request.id)).toBeNull()
    expect(await store.get(foreign, first.request.id)).toBeNull()
    expect(await store.change(other, second.request.id, 2, { kind: 'message-added', message: 'Hi', documentIds: [doc!.documents[0].id] })).toBeNull()
    const db = database()
    try {
      db.exec('PRAGMA foreign_keys = ON')
      expect(() => db.prepare('INSERT INTO message_documents VALUES (?, ?, ?, ?, ?)')
        .run(other.firmId, other.clientId, second.request.id, message!.messages[0].id, doc!.documents[0].id)).toThrow()
    } finally { db.close() }
    await expect(store.list({ ...other, firmId: api.prototypeOtherFirm })).rejects.toBeInstanceOf(api.PrototypeAccessError)
    await expect(store.list({ ...other, userId: randomUUID() })).rejects.toBeInstanceOf(api.PrototypeAccessError)
    expect(await store.get(api.prototypeContext, randomUUID())).toBeNull()
  })
  it('rejects invalid input and stale changes without modifying history', async () => {
    const store = open()
    const created = await store.create(api.prototypeContext, 'Synthetic question')
    await expect(store.create(api.prototypeContext, ' ')).rejects.toThrow('Invalid text')
    await expect(store.change(api.prototypeContext, created.request.id, 1, { kind: 'status-changed', status: 'Completed' })).rejects.toThrow('completion')
    await expect(store.change(api.prototypeContext, created.request.id, 1, { kind: 'message-added', message: '', documentIds: [] })).rejects.toThrow('Invalid text')
    const id = randomUUID()
    await expect(store.change(api.prototypeContext, created.request.id, 1, { kind: 'message-added', message: 'x', documentIds: [id, id] })).rejects.toThrow('Invalid document IDs')
    expect(await store.change(api.prototypeContext, created.request.id, 2, { kind: 'status-changed', status: 'Sent' })).toBeNull()
    expect(await store.get(api.prototypeContext, created.request.id)).toEqual(created)
  })
  it('allows archived reads but rejects writes and revoked fixture grants', async () => {
    const store = open()
    const created = await store.create(api.prototypeContext, 'Synthetic question')
    const db = database()
    try {
      db.prepare('UPDATE companies SET archived=1 WHERE client_id=?').run(api.prototypeContext.clientId)
      expect(await store.get(api.prototypeContext, created.request.id)).toEqual(created)
      await expect(store.create(api.prototypeContext, 'Blocked')).rejects.toBeInstanceOf(api.PrototypeAccessError)
      await expect(store.change(api.prototypeContext, created.request.id, 1, { kind: 'status-changed', status: 'Sent' })).rejects.toBeInstanceOf(api.PrototypeAccessError)
      db.prepare('UPDATE client_grants SET active=0 WHERE client_id=?').run(api.prototypeContext.clientId)
      await expect(store.get(api.prototypeContext, created.request.id)).rejects.toBeInstanceOf(api.PrototypeAccessError)
    } finally { db.close() }
  })
  it('checks fixture firm membership and role in each transaction', async () => {
    const store = open()
    const created = await store.create(api.prototypeContext, 'Synthetic question')
    const db = database()
    try {
      db.prepare("UPDATE firm_grants SET role='client_viewer' WHERE firm_id=?").run(api.prototypeContext.firmId)
      expect(await store.get(api.prototypeContext, created.request.id)).toEqual(created)
      await expect(store.create(api.prototypeContext, 'Blocked')).rejects.toBeInstanceOf(api.PrototypeAccessError)
      await expect(store.get({ ...api.prototypeContext, requireOwner: true }, created.request.id)).rejects.toBeInstanceOf(api.PrototypeAccessError)
      db.prepare('UPDATE firm_grants SET active=0 WHERE firm_id=?').run(api.prototypeContext.firmId)
      await expect(store.get(api.prototypeContext, created.request.id)).rejects.toBeInstanceOf(api.PrototypeAccessError)
    } finally { db.close() }
  })
  it('rolls back request, message and activity after a database failure', async () => {
    const store = open()
    const created = await store.create(api.prototypeContext, 'Synthetic question')
    const db = database()
    try {
      db.exec("CREATE TRIGGER fail_activity BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END")
      await expect(store.change(api.prototypeContext, created.request.id, 1, { kind: 'message-added', message: 'Synthetic', documentIds: [] })).rejects.toThrow('synthetic failure')
      await expect(store.create(api.prototypeContext, 'Another synthetic request')).rejects.toThrow('synthetic failure')
      expect(await store.get(api.prototypeContext, created.request.id)).toEqual(created)
      expect(await store.list(api.prototypeContext)).toEqual([created.request])
    } finally { db.close() }
  })
  it('enforces schema version, duplicate and ownership constraints', async () => {
    const store = open()
    const created = await store.create(api.prototypeContext, 'Synthetic question')
    const db = database()
    try {
      db.exec('PRAGMA foreign_keys = ON')
      expect(() => db.prepare('INSERT INTO requests SELECT * FROM requests WHERE id=?').run(created.request.id)).toThrow()
      expect(() => db.prepare('INSERT INTO requests VALUES (?, ?, ?, 1, ?)').run(api.prototypeOtherFirm, api.prototypeContext.clientId, randomUUID(), '{}')).toThrow()
      db.exec('PRAGMA user_version = 999')
      expect(() => open()).toThrow('Unsupported prototype schema version')
    } finally { db.close() }
  })
  it('rolls back a failed initial schema migration', () => {
    const db = database()
    try {
      db.exec('CREATE TABLE activity (id TEXT)')
      expect(() => open()).toThrow()
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(0)
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='companies'").get()).toBeUndefined()
    } finally { db.close() }
  })
  it('serializes competing writes from independent processes', async () => {
    const store = open()
    const created = await store.create(api.prototypeContext, 'Synthetic question')
    const children: ChildProcess[] = []
    let ready = 0
    try {
      const completed = [0, 1].map(() => new Promise<boolean>((resolveResult, reject) => {
        const child = fork(resolve('test-support', 'sqliteRequestRaceWorker.ts'), [directory, created.request.id], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
        children.push(child)
        let errorOutput = ''
        child.stderr?.on('data', (data: Buffer) => { errorOutput += data.toString() })
        child.on('error', reject)
        child.on('exit', (code) => { if (code !== 0) reject(new Error(`Worker failed (${code}): ${errorOutput}`)) })
        child.on('message', (message: unknown) => {
          if (message === 'ready') {
            ready++
            if (ready === 2) children.forEach((item) => item.send('start'))
          } else if (typeof message === 'object' && message !== null && 'changed' in message && typeof message.changed === 'boolean') resolveResult(message.changed)
        })
      }))
      expect((await Promise.all(completed)).sort()).toEqual([false, true])
      const result = await store.get(api.prototypeContext, created.request.id)
      expect(result?.request.version).toBe(2)
      expect(result?.activity).toHaveLength(2)
    } finally {
      for (const child of children) if (child.connected) child.disconnect()
    }
  }, 20000)
  it('refuses database directories outside the system temporary directory', () => {
    expect(() => new api.SqliteRequestPrototype(process.cwd())).toThrow('temporary directory')
  })
  it('refuses a non-file at the prototype database path', () => {
    mkdirSync(join(directory, 'ledgerops-synthetic-prototype.sqlite'))
    expect(() => open()).toThrow('regular file')
  })
})
