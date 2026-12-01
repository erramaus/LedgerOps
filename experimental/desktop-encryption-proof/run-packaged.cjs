'use strict'
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const [exe, report] = process.argv.slice(2)
if (!exe || !report || !path.isAbsolute(exe) || !path.isAbsolute(report)) throw new Error('Specify absolute packaged application and report paths.')
if (fs.existsSync(report)) fs.unlinkSync(report)
const isolatedTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledgerops-proof-temp-'))
const env = { ...process.env, LEDGEROPS_PROOF_REPORT: report, TEMP: isolatedTemp, TMP: isolatedTemp, TMPDIR: isolatedTemp }
delete env.ELECTRON_RUN_AS_NODE
let result
try { result = spawnSync(exe, [], { env, timeout: 60000, encoding: 'utf8' }) }
finally { fs.rmSync(isolatedTemp, { recursive: true, force: true }) }
if (result.error) throw result.error
if (!fs.existsSync(report)) throw new Error(`Packaged application produced no report; exit ${result.status}.`)
const summary = JSON.parse(fs.readFileSync(report, 'utf8'))
console.log(JSON.stringify(summary, null, 2))
if (result.status !== 0 || !summary.ok || !summary.packaged ||
    summary.platform !== process.platform || summary.architecture !== process.arch) process.exitCode = 1
