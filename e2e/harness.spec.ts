import { expect, test } from '@playwright/test'
import express from 'express'
import { FakeHttpServer } from './fakeHttpServer'

test('fake routers reuse connections and isolate their data between test servers', async () => {
  const sockets = new Set<number>()
  const makeApp = () => {
    const app = express()
    let value = 0
    app.get('/value', (req, res) => {
      if (req.socket.remotePort === undefined) throw new Error('Missing client port')
      sockets.add(req.socket.remotePort)
      res.json({ value: ++value })
    })

    return app
  }
  const firstApp = makeApp()
  const secondApp = makeApp()
  const first = new FakeHttpServer([firstApp])
  const second = new FakeHttpServer([secondApp])
  await first.start()
  try {
    await second.start()
    try {
      for (let index = 1; index <= 30; index++) {
        expect(await first.handle(firstApp, 'GET', '/value')).toEqual({ status: 200, json: { value: index } })
      }
      expect(sockets.size).toBe(1)
      const concurrent = await Promise.all(Array.from({ length: 40 }, () => first.handle(firstApp, 'GET', '/value')))
      expect(concurrent.every((response) => response.status === 200)).toBe(true)
      expect(sockets.size).toBeLessThanOrEqual(4)
      expect(await second.handle(secondApp, 'GET', '/value')).toEqual({ status: 200, json: { value: 1 } })
      await expect(first.handle(secondApp, 'GET', '/value')).rejects.toThrow('Unregistered browser-test router')
    } finally {
      await second.close()
    }
  } finally {
    await first.close()
  }
})

test('the browser test server never proxies unmocked API requests to a local backend', async ({ request }) => {
  const response = await request.get('/api/__unmocked_browser_test__')
  expect(response.status()).toBe(404)
})
