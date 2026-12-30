'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { constants } = fs
const { randomBytes, createHash } = require('node:crypto')

module.exports = function testClosedDatabaseBackup(Database, DatabaseSync, directory, source, key, expected, marker) {
  const checks = {}
  const backup = path.join(directory, 'fictional-backup.sqlite')
  const restored = path.join(directory, 'fictional-restore.sqlite')
  const partial = path.join(directory, 'fictional-partial.sqlite')
  const interrupted = path.join(directory, 'fictional-interrupted.sqlite')
  const corrupted = path.join(directory, 'fictional-corrupted-backup.sqlite')
  const truncated = path.join(directory, 'fictional-truncated-backup.sqlite')
  const markerUtf8 = Buffer.from(marker)
  const markerUtf16 = Buffer.from(marker, 'utf16le')

  function verify(file, secret) {
    if (!Buffer.isBuffer(secret) || secret.length !== 32) throw new Error('A 256-bit key is required')
    const db = new Database(file, { readonly: true, fileMustExist: true })
    try {
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.key(secret)
      db.pragma('temp_store=MEMORY')
      assert.deepEqual(db.pragma('integrity_check', { simple: true }), 'ok')
      assert.equal(db.prepare('SELECT value FROM fictional').get().value, expected)
    } finally {
      db.close()
    }
  }

  function publish(destination, interrupt) {
    fs.copyFileSync(source, partial, constants.COPYFILE_EXCL)
    try {
      verify(partial, key)
      if (interrupt) throw new Error('Simulated interruption before publication')
      fs.linkSync(partial, destination)
    } finally {
      fs.unlinkSync(partial)
    }
  }

  assert.equal(fs.existsSync(`${source}-wal`), false, 'Source must be closed and checkpointed')
  assert.equal(fs.existsSync(`${source}-journal`), false, 'Source must have no active journal')
  verify(source, key)
  publish(backup, false)
  verify(backup, key)
  checks.backupIntegrity = true
  const contents = fs.readFileSync(backup)
  assert.equal(contents.includes(markerUtf8), false)
  assert.equal(contents.includes(markerUtf16), false)
  const ordinary = new DatabaseSync(backup, { readOnly: true })
  try { assert.throws(() => ordinary.prepare('SELECT value FROM fictional').get(), /encrypted|not a database/i) } finally { ordinary.close() }
  checks.backupEncrypted = true
  assert.throws(() => verify(backup, undefined), /256-bit key/)
  const wrongKey = randomBytes(32)
  try { assert.throws(() => verify(backup, wrongKey)) } finally { wrongKey.fill(0) }
  checks.missingAndWrongKeysRejected = true
  fs.copyFileSync(backup, corrupted, constants.COPYFILE_EXCL)
  const damaged = fs.readFileSync(corrupted)
  damaged.fill(0, 0, Math.min(256, damaged.length))
  fs.writeFileSync(corrupted, damaged)
  assert.throws(() => verify(corrupted, key))
  fs.copyFileSync(backup, truncated, constants.COPYFILE_EXCL)
  fs.truncateSync(truncated, Math.floor(contents.length / 2))
  assert.throws(() => verify(truncated, key))
  checks.corruptedBackupRejected = true
  const originalHash = createHash('sha256').update(contents).digest('hex')
  assert.throws(() => publish(interrupted, true), /Simulated interruption/)
  assert.equal(fs.existsSync(interrupted), false)
  assert.equal(fs.existsSync(partial), false)
  assert.equal(createHash('sha256').update(fs.readFileSync(backup)).digest('hex'), originalHash)
  assert.throws(() => publish(backup, false), { code: 'EEXIST' })
  verify(backup, key)
  checks.interruptedAndOverwriteProtected = true
  fs.copyFileSync(backup, restored, constants.COPYFILE_EXCL)
  verify(restored, key)
  verify(restored, key)
  checks.restoreAndReopen = true
  return checks
}
