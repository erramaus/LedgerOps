import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { protectLocalhostCallbackPort } from '../scripts/local-sandbox-loopback.js'

describe.skipIf(process.platform !== 'win32')('local Sandbox callback loopback protection', () => {
  it('reserves IPv6 and forwards callback traffic only to the IPv4 local server', async () => {
    const upstream = createServer((_request, response) => response.end('fictional callback'))
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Expected a local TCP port.')
    let closeProxy: (() => void) | undefined
    try {
      closeProxy = await protectLocalhostCallbackPort(address.port)
      const response = await fetch(`http://[::1]:${address.port}/api/local-quickbooks/callback`)
      expect(await response.text()).toBe('fictional callback')
      const competitor = createTcpServer()
      try {
        const error = await new Promise<NodeJS.ErrnoException>((resolve, reject) => {
          competitor.once('error', resolve)
          competitor.listen({ host: '::1', port: address.port, ipv6Only: true }, () => reject(new Error('IPv6 port was not reserved.')))
        })
        expect(error.code).toBe('EADDRINUSE')
      } finally { competitor.close() }
    } finally {
      closeProxy?.()
      await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()))
    }
  })
})
