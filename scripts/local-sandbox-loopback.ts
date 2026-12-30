import { lookup } from 'node:dns/promises'
import { createConnection, createServer, type Socket } from 'node:net'

export async function protectLocalhostCallbackPort(port: number) {
  const addresses = await lookup('localhost', { all: true, verbatim: true })
  if (!addresses.some((item) => item.address === '127.0.0.1')
    || addresses.some((item) => item.address !== '127.0.0.1' && item.address !== '::1')) {
    throw new Error('localhost does not resolve exclusively to loopback addresses.')
  }
  const sockets = new Set<Socket>()
  const server = createServer((incoming) => {
    const upstream = createConnection({ host: '127.0.0.1', port })
    sockets.add(incoming)
    sockets.add(upstream)
    incoming.once('close', () => sockets.delete(incoming))
    upstream.once('close', () => sockets.delete(upstream))
    incoming.once('error', () => upstream.destroy())
    upstream.once('error', () => incoming.destroy())
    incoming.pipe(upstream).pipe(incoming)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: '::1', port, ipv6Only: true }, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  let closed = false
  return () => {
    if (closed) return
    closed = true
    for (const socket of sockets) socket.destroy()
    server.close()
  }
}
