'use strict'
const { app } = require('electron')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')

const reportFile = process.env.LEDGEROPS_PROOF_REPORT
if (!reportFile || !path.isAbsolute(reportFile)) throw new Error('An absolute proof report path is required.')

app.whenReady().then(async () => {
  const checks = {}
  let work
  let key
  let db
  let recovered
  let summary
  try {
    assert.equal(app.isPackaged, true, 'A packaged Electron application is required')
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined, 'Electron Node mode is not permitted')
    assert.ok(['win32', 'darwin'].includes(process.platform))
    const Database = require('better-sqlite3-multiple-ciphers')
    if (process.env.LEDGEROPS_PROOF_INTEROP_MODE) {
      const result = require('./interoperability.cjs')(Database, process.env.LEDGEROPS_PROOF_INTEROP_MODE, process.env.LEDGEROPS_PROOF_INTEROP_DIRECTORY || '')
      summary = { ok: true, packaged: app.isPackaged, platform: process.platform, architecture: process.arch, electron: process.versions.electron, interoperability: result }
      fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2))
      app.exit(0)
      return
    }
    const { DatabaseSync } = require('node:sqlite')
    const { wrapKey, unwrapKey } = require('./protected-key.cjs')
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerops-encryption-fiction-'))
    const file = path.join(work, 'fictional.sqlite')
    const marker = `FICTIONAL_LEDGER_${randomBytes(24).toString('hex')}`
    const markerUtf8 = Buffer.from(marker)
    const markerUtf16 = Buffer.from(marker, 'utf16le')
    const observed = new Set()
    key = randomBytes(32)
    const keyFile = path.join(work, 'synthetic-key.wrapped')
    await assert.rejects(unwrapKey(keyFile))
    checks.missingKeyRejected = true
    await wrapKey(keyFile, key)
    assert.equal(fs.readFileSync(keyFile).includes(key), false)
    assert.equal(fs.readFileSync(keyFile).includes(Buffer.from(key.toString('base64'))), false)
    recovered = await unwrapKey(keyFile)
    assert.deepEqual(recovered, key)
    checks.sameUserProtectedKeyRoundTrip = true
    function open(secret, databaseFile = file) {
      const db = new Database(databaseFile)
      try {
        db.pragma("cipher='sqlcipher'")
        assert.equal(db.pragma('cipher', { simple: true }), 'sqlcipher')
        db.pragma('legacy=4')
        db.key(secret)
        db.pragma('temp_store=MEMORY')
        assert.equal(db.pragma('temp_store', { simple: true }), 2)
        return db
      } catch (error) { db.close(); throw error }
    }
    function inspect(label, required) {
      const entries = fs.readdirSync(work, { withFileTypes: true })
      if (required) assert.ok(entries.some((entry) => entry.name === required), `${label}: expected artifact absent`)
      for (const entry of entries) {
        assert.ok(entry.isFile(), `${label}: unexpected directory`)
        const content = fs.readFileSync(path.join(work, entry.name))
        assert.equal(content.includes(markerUtf8), false, `${label}: UTF-8 marker found`)
        assert.equal(content.includes(markerUtf16), false, `${label}: UTF-16 marker found`)
        observed.add(entry.name.endsWith('-wal') ? 'wal' : entry.name.endsWith('-journal') ? 'journal' : entry.name.endsWith('-shm') ? 'shm' : entry.name.endsWith('.wrapped') ? 'wrapped-key' : 'database')
      }
    }
    function inspectTemporaryFiles(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const name = path.join(directory, entry.name)
        if (entry.isDirectory()) inspectTemporaryFiles(name)
        else if (entry.isFile()) {
          const contents = fs.readFileSync(name)
          assert.equal(contents.includes(markerUtf8), false, 'Temporary artifact contained UTF-8 marker')
          assert.equal(contents.includes(markerUtf16), false, 'Temporary artifact contained UTF-16 marker')
        } else throw new Error('Unexpected non-file temporary artifact')
      }
    }
    db = open(recovered)
    const versions = db.prepare('SELECT sqlite3mc_version() AS cipher, sqlite_version() AS sqlite').get()
    assert.equal(versions.cipher, 'SQLite3 Multiple Ciphers 2.7.1')
    db.exec('CREATE TABLE fictional (value TEXT NOT NULL)')
    db.prepare('INSERT INTO fictional VALUES (?)').run(marker)
    assert.equal(db.prepare('SELECT value FROM fictional').get().value, marker)
    checks.create = true
    inspect('database', 'fictional.sqlite')
    db.pragma('journal_mode=DELETE')
    db.exec('BEGIN IMMEDIATE')
    db.prepare('UPDATE fictional SET value=?').run(`${marker} journal`)
    inspect('rollback journal', 'fictional.sqlite-journal')
    db.exec('ROLLBACK')
    checks.rollbackJournalInspected = true
    assert.equal(db.pragma('journal_mode=WAL', { simple: true }).toLowerCase(), 'wal')
    db.prepare('UPDATE fictional SET value=?').run(`${marker} wal`)
    inspect('WAL', 'fictional.sqlite-wal')
    checks.walInspected = true
    db.close()
    db = open(recovered)
    assert.equal(db.prepare('SELECT value FROM fictional').get().value, `${marker} wal`)
    const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)')[0]
    assert.equal(checkpoint.busy, 0, 'WAL checkpoint must complete before backup')
    db.close()
    checks.reopenCorrectKey = true
    checks.backup = require('./backup-proof.cjs')(Database, DatabaseSync, work, file, recovered, `${marker} wal`, marker)
    db = open(randomBytes(32))
    assert.throws(() => db.prepare('SELECT value FROM fictional').get(), /encrypted|not a database/i)
    db.close()
    checks.wrongKeyRejected = true
    const ordinary = new DatabaseSync(file, { readOnly: true })
    try { assert.throws(() => ordinary.prepare('SELECT value FROM fictional').get(), /encrypted|not a database/i) } finally { ordinary.close() }
    checks.ordinarySqliteRejected = true
    const damagedFile = path.join(work, 'damaged.sqlite')
    fs.copyFileSync(file, damagedFile)
    const bytes = fs.readFileSync(damagedFile)
    bytes.fill(0, 0, Math.min(256, bytes.length))
    fs.writeFileSync(damagedFile, bytes)
    db = open(recovered, damagedFile)
    assert.throws(() => db.prepare('SELECT value FROM fictional').get())
    db.close()
    checks.corruptedDatabaseRejected = true
    fs.writeFileSync(keyFile, randomBytes(64))
    await assert.rejects(unwrapKey(keyFile))
    checks.corruptedProtectedKeyRejected = true
    fs.unlinkSync(keyFile)
    await assert.rejects(unwrapKey(keyFile))
    checks.keyLossFailsClosed = true
    inspect('closed database', 'fictional.sqlite')
    inspectTemporaryFiles(os.tmpdir())
    checks.plaintextMarkerAbsent = true
    checks.temporaryStoreMemory = true
    summary = {
      ok: true, packaged: app.isPackaged, platform: process.platform, architecture: process.arch,
      electron: process.versions.electron, node: process.versions.node,
      binding: require('better-sqlite3-multiple-ciphers/package.json').version,
      sqlite: versions.sqlite, sqlite3MultipleCiphers: versions.cipher,
      selectedCipher: 'SQLite3MultipleCiphers SQLCipher-compatible v4 mode',
      observedArtifacts: [...observed].sort(), checks,
    }
  } catch (error) {
    summary = { ok: false, packaged: app.isPackaged, platform: process.platform, architecture: process.arch, electron: process.versions.electron, checks, error: error instanceof Error ? error.message : 'Unknown error' }
  } finally {
    if (key) key.fill(0)
    if (recovered) recovered.fill(0)
    try {
      if (db && db.open) db.close()
      if (work) fs.rmSync(work, { recursive: true, force: true })
    } catch {
      summary = { ok: false, error: 'Could not clean up synthetic proof database.', checks }
    }
  }
  fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2))
  app.exit(summary.ok ? 0 : 1)
}).catch(() => { app.exit(1) })
