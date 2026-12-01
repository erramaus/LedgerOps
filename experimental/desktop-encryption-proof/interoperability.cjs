'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')

// Public fixture-only key; never use for real data or secure key storage.
module.exports = function interoperability(Database, mode, directory) {
  if (!path.isAbsolute(directory)) throw new Error('An absolute fixture directory is required')
  const file = path.join(directory, 'synthetic-interoperability.sqlite')
  const key = createHash('sha256').update('LedgerOps public fictional interoperability test v1').digest()
  const marker = 'FICTIONAL_INTEROP_PUBLIC_FIXTURE_V1'
  let db
  try {
    if (mode === 'create') {
      fs.mkdirSync(directory, { recursive: false })
      db = new Database(file)
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.key(key)
      db.pragma('temp_store=MEMORY')
      db.exec('CREATE TABLE fixture (value TEXT NOT NULL)')
      db.prepare('INSERT INTO fixture VALUES (?)').run(marker)
      db.close()
      assert.equal(fs.readFileSync(file).includes(Buffer.from(marker)), false)
      assert.equal(fs.readFileSync(file).includes(key), false)
      assert.deepEqual(fs.readdirSync(directory), ['synthetic-interoperability.sqlite'])
      return { mode, created: true, source: process.platform, architecture: process.arch }
    }
    if (mode !== 'read') throw new Error('Unknown fixture mode')
    assert.deepEqual(fs.readdirSync(directory), ['synthetic-interoperability.sqlite'])
    db = new Database(file, { readonly: true, fileMustExist: true })
    db.pragma("cipher='sqlcipher'")
    db.pragma('legacy=4')
    db.key(key)
    assert.equal(db.prepare('SELECT value FROM fixture').get().value, marker)
    db.close()
    return { mode, read: true }
  } finally {
    if (db && db.open) db.close()
    if (key) key.fill(0)
  }
}
