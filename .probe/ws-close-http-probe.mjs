// Same handshake, but through http.Server's 'upgrade' event, to see whether the
// close callback still arrives.
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { acceptWebSocket, isWebSocketRequest } = await import(pathToFileURL(path.join(here, '..', 'lib', 'ws.mjs')).href)

const server = http.createServer((req, res) => res.writeHead(426).end('ws only'))
server.on('upgrade', (req, socket, head) => {
  console.log('upgrade event; head bytes =', head.length, 'isWS =', isWebSocketRequest(req))
  const conn = acceptWebSocket(req, socket, {
    onText: (value) => console.log('text:', value),
    onClose: () => console.log('*** onClose fired ***'),
  })
  console.log('conn created:', Boolean(conn))
  socket.on('close', () => console.log('raw close'))
  socket.on('end', () => console.log('raw end'))
  socket.on('error', (e) => console.log('raw error', e.message))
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
client.on('data', (b) => console.log('client got', b.length, 'bytes:', b.toString('latin1').split('\r\n')[0]))
client.on('close', () => console.log('client closed'))

setTimeout(() => {
  console.log('destroying client')
  client.destroy()
}, 500)
setTimeout(() => {
  server.close()
  process.exit(0)
}, 2000)
