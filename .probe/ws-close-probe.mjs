// Does acceptWebSocket report a client disconnect at all?
import net from 'node:net'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { acceptWebSocket, isWebSocketRequest } = await import(pathToFileURL(path.join(here, '..', 'lib', 'ws.mjs')).href)

const server = net.createServer((socket) => {
  let handled = false
  socket.on('data', (chunk) => {
    if (handled) return
    const text = chunk.toString('latin1')
    if (!text.includes('\r\n\r\n')) return
    handled = true
    const req = { headers: { upgrade: 'websocket', 'sec-websocket-key': 'x' } }
    console.log('isWebSocketRequest', isWebSocketRequest(req))
    const conn = acceptWebSocket(req, socket, {
      onText: (value) => console.log('server got text:', value),
      onClose: () => console.log('*** onClose fired ***'),
    })
    console.log('server conn created:', Boolean(conn))
    socket.on('close', () => console.log('server raw socket close'))
    socket.on('end', () => console.log('server raw socket end'))
  })
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port

const client = net.connect(port, '127.0.0.1', () => {
  const key = crypto.randomBytes(16).toString('base64')
  client.write([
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
client.on('data', () => {})
client.on('close', () => console.log('client socket closed'))
setTimeout(() => {
  console.log('destroying client')
  client.destroy()
}, 500)
setTimeout(() => {
  server.close()
  process.exit(0)
}, 2000)
