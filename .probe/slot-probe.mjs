// Why does a disconnected client keep its slot? Connect, destroy, watch the count.
import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
process.env.DSH_LISTEN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-listen-slots-'))
const load = (n) => import(pathToFileURL(path.join(here, '..', 'lib', n)).href)
const { createRelay } = await load('relay.mjs')
const { createWsServer } = await load('ws-server.mjs')

const relay = createRelay({ asr: null, config: { wsMaxClients: 4 }, logger: { info() {}, warn: () => {} } })
const listener = createWsServer({ relay, host: '127.0.0.1', logger: { info() {}, warn: () => {} } })
const { port } = await listener.start(0)

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

async function connect() {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64')
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write([
        'GET / HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'))
    })
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const text = buffer.toString('latin1')
      if (text.includes('\r\n\r\n')) resolve({ socket, head: text.split('\r\n')[0] })
    })
    socket.on('error', reject)
  })
}

const a = await connect()
console.log('after connect 1:', relay.size(), '·', a.head)
await delay(100)
a.socket.destroy()
await delay(500)
console.log('after destroy 1:', relay.size())

const b = await connect()
console.log('after connect 2:', relay.size(), '·', b.head)
await delay(100)
b.socket.end()
await delay(500)
console.log('after end 2:', relay.size())

const c = await connect()
console.log('after connect 3:', relay.size(), '·', c.head)
c.socket.destroy()
await delay(300)
console.log('final:', relay.size())
listener.stop()
process.exit(0)
