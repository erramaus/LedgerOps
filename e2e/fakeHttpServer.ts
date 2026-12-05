import express from 'express'
import { Agent, createServer } from 'node:http'
import request from 'supertest'

export class FakeHttpServer {
  private readonly app = express()
  private readonly server = createServer(this.app)
  private readonly agent = new Agent({ keepAlive: true, maxSockets: 4 })
  private readonly paths = new Map<express.Express, string>()

  constructor(apps: express.Express[]) {
    apps.forEach((app, index) => {
      const path = `/__test_router_${index}`
      this.paths.set(app, path)
      this.app.use(path, app)
    })
  }

  async start() {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject)
        resolve()
      })
    })
  }

  async close() {
    this.agent.destroy()
    const closed = new Promise<void>((resolve, reject) => {
      this.server.close((error) => error ? reject(error) : resolve())
    })
    this.server.closeAllConnections()
    await closed
  }

  async handle(app: express.Express, method: string, path: string, body?: unknown) {
    const prefix = this.paths.get(app)
    if (!prefix) throw new Error('Unregistered browser-test router')
    const client = request(this.server)
    const target = `${prefix}${path}`
    let test
    switch (method) {
      case 'GET': test = client.get(target); break
      case 'POST': test = client.post(target); break
      case 'PUT': test = client.put(target); break
      case 'PATCH': test = client.patch(target); break
      case 'DELETE': test = client.delete(target); break
      default: throw new Error(`Unsupported browser-test request method: ${method}`)
    }
    test.agent(this.agent)
    const response = method === 'GET' ? await test : await test.send((body ?? {}) as object)
    return { status: response.status, json: response.body }
  }
}
