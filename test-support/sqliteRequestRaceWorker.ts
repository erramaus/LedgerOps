import { SqliteRequestPrototype, prototypeContext } from './sqliteRequestPrototype.js'

const [directory, id] = process.argv.slice(2)
if (!directory || !id || !process.send) throw new Error('Prototype worker requires an IPC channel and test arguments.')
const store = new SqliteRequestPrototype(directory)
process.send('ready')
process.once('message', async () => {
  try {
    const result = await store.change(prototypeContext, id, 1, { kind: 'status-changed', status: 'Sent' })
    await store.close()
    process.send?.({ changed: result !== null })
    process.disconnect?.()
  } catch (error) {
    console.error(error)
    process.exitCode = 1
    process.disconnect?.()
  }
})
