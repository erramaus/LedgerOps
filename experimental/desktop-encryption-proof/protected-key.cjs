'use strict'
const fs = require('node:fs')
const { safeStorage } = require('electron')

async function wrapKey(file, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Invalid synthetic key')
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('OS key protection unavailable')
  const wrapped = await safeStorage.encryptStringAsync(key.toString('base64'))
  fs.writeFileSync(file, wrapped, { flag: 'wx', mode: 0o600 })
}

async function unwrapKey(file) {
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('OS key protection unavailable')
  const wrapped = fs.readFileSync(file)
  const result = await safeStorage.decryptStringAsync(wrapped)
  if (result.isTemporarilyUnavailable || typeof result.result !== 'string') throw new Error('Protected key unavailable')
  const value = Buffer.from(result.result, 'base64')
  if (value.length !== 32 || value.toString('base64') !== result.result) throw new Error('Invalid protected key')
  return value
}

module.exports = { wrapKey, unwrapKey }
