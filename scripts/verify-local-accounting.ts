import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmdirSync, unlinkSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

async function assertFree(port: number) {
  await new Promise<void>((resolve, reject) => {
    const server = createServer()
    server.once('error', () => reject(new Error(`Local port ${port} is already in use.`)))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve()))
  })
}

async function waitReady(child: ChildProcess) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Local accounting services exited before becoming ready.')
    try {
      const [api, web] = await Promise.all([
        fetch('http://127.0.0.1:3001/api/auth/session'),
        fetch('http://127.0.0.1:5173/LedgerOps/'),
      ])
      if (api.ok && web.ok && (await api.json() as { configured?: boolean }).configured === true) return
    } catch { /* Services are still starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error('Local accounting services did not become ready.')
}

async function testPhase(phase: string, marker: string) {
  const child = spawn(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', 'playwright.connected.config.ts'], {
    stdio: 'inherit',
    env: { ...process.env, LEDGEROPS_CONNECTED_E2E: 'true', LEDGEROPS_CONNECTED_E2E_PHASE: phase, LEDGEROPS_CONNECTED_E2E_MARKER: marker },
  })
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  if (code !== 0) throw new Error(`Connected browser test phase ${phase} failed.`)
}

async function main() {
  if (process.env.NODE_ENV === 'production' || process.env.CI || process.env.DATABASE_URL) {
    throw new Error('Connected browser verification is restricted to local development.')
  }
  if (!process.env.LEDGEROPS_LOCAL_USER_PASSWORD || process.env.LEDGEROPS_LOCAL_USER_PASSWORD.length < 12) {
    throw new Error('Set the local fictional user password before running connected verification.')
  }
  await assertFree(3001)
  await assertFree(5173)
  const directory = mkdtempSync(path.join(tmpdir(), 'ledgerops-connected-e2e-'))
  const marker = path.join(directory, 'draft-marker')
  const services = spawn(process.execPath, ['--import', 'tsx', 'scripts/local-accounting.ts'], {
    env: process.env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  try {
    await waitReady(services)
    await testPhase('before', marker)
    const restarted = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Local backend restart timed out.')), 30_000)
      services.once('message', (message: unknown) => {
        clearTimeout(timeout)
        if (message && typeof message === 'object' && 'event' in message && message.event === 'backend-restarted') resolve()
        else reject(new Error('Unexpected local backend restart response.'))
      })
    })
    services.send({ command: 'restart-backend' })
    await restarted
    await waitReady(services)
    await testPhase('after', marker)
  } finally {
    if (services.exitCode === null && services.signalCode === null && services.connected) {
      const exited = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          services.kill()
          reject(new Error('Local test services did not stop in time.'))
        }, 10_000)
        services.once('exit', () => { clearTimeout(timeout); resolve() })
      })
      services.send({ command: 'stop' })
      await exited
    }
    if (existsSync(marker)) unlinkSync(marker)
    rmdirSync(directory)
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Local accounting verification failed.')
  process.exitCode = 1
})
