import { spawn } from 'node:child_process'
import path from 'node:path'

export interface LocalQuickBooksTokenProtection {
  protect(value: Buffer): Promise<Buffer>
  unprotect(value: Buffer): Promise<Buffer>
}

function script(operation: 'protect' | 'unprotect') {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$inputText = [Console]::In.ReadToEnd()
$bytes = [Convert]::FromBase64String($inputText)
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
if ('${operation}' -eq 'protect') {
  $result = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)
} elseif ('${operation}' -eq 'unprotect') {
  $result = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, $scope)
} else {
  throw 'Invalid operation.'
}
[Console]::Out.Write([Convert]::ToBase64String($result))
`
}

async function transform(operation: 'protect' | 'unprotect', value: Buffer): Promise<Buffer> {
  const systemRoot = process.env.SystemRoot
  if (process.platform !== 'win32' || !systemRoot) throw new Error('Windows user-bound token protection is required.')
  if (value.length < 1 || value.length > 65536) throw new Error('Invalid protected token data.')
  return new Promise((resolve, reject) => {
    const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', script(operation)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let length = 0
    let settled = false
    const timer = setTimeout(() => {
      child.kill()
      fail()
    }, 10000)
    const fail = () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error('Windows user-bound token protection failed.'))
      }
    }
    child.once('error', fail)
    child.stdin.once('error', () => { child.kill(); fail() })
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length
      if (length > 131072) {
        child.kill()
        fail()
      } else chunks.push(chunk)
    })
    child.once('close', (code) => {
      if (settled) return
      const text = Buffer.concat(chunks).toString('ascii')
      if (code !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return fail()
      settled = true
      clearTimeout(timer)
      resolve(Buffer.from(text, 'base64'))
    })
    child.stdin.end(value.toString('base64'))
  })
}

export const windowsUserTokenProtection: LocalQuickBooksTokenProtection = {
  protect: (value) => transform('protect', value),
  unprotect: (value) => transform('unprotect', value),
}
