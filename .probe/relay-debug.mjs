// Focused probe: correct client framing, and raw dump of every server frame.
import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
process.env.DSH_LISTEN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-listen-dbg-'))
const load = (n) => import(pathToFileURL(path.join(here, '..', 'lib', n)).href)
const { createRelay } = await load('relay.mjs')
const { createWsServer } = await load('ws-server.mjs')
const { createAsr } = await load('asr/service.mjs')

const asrServer = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    if (req.method === 'GET') return res.writeHead(200).end('{}')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ text: '好', model: 'stub' }))
  })
})
await new Promise((r) => asrServer.listen(0, '127.0.0.1', r))
const asr = createAsr({ logger: { info() {}, warn() {} } })
asr.write({ baseUrl: `http://127.0.0.1:${asrServer.address().port}` })

const relay = createRelay({ asr, config: {}, logger: { info() {}, warn: () => {} } })
const listener = createWsServer({ relay, host: '127.0.0.1', logger: { info() {}, warn: () => {} } })
const { port } = await listener.start(0)

const socket = net.connect(port, '127.0.0.1')
let handshaken = false
let buffer = Buffer.alloc(0)

function sendFrame(opcode, payload) {
  const mask = crypto.randomBytes(4)
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  const masked = Buffer.alloc(len)
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i & 3]
  socket.write(Buffer.concat([header, mask, masked]))
}

socket.on('data', (chunk) => {
  if (!handshaken) {
    const text = chunk.toString('latin1')
    const end = text.indexOf('\r\n\r\n')
    if (end === -1) return
    handshaken = true
    buffer = chunk.subarray(Buffer.byteLength(text.slice(0, end + 4), 'latin1'))
    console.log('handshake ok')
    start()
  } else {
    buffer = Buffer.concat([buffer, chunk])
  }
  for (;;) {
    if (buffer.length < 2) return
    const opcode = buffer[0] & 0x0f
    const fin = (buffer[0] & 0x80) !== 0
    let len = buffer[1] & 0x7f
    let offset = 2
    if (len === 126) {
      if (buffer.length < 4) return
      len = buffer.readUInt16BE(2)
      offset = 4
    } else if (len === 127) {
      if (buffer.length < 10) return
      len = Number(buffer.readBigUInt64BE(2))
      offset = 10
    }
    if (buffer.length < offset + len) {
      console.log(`  waiting: need ${offset + len}, have ${buffer.length}`)
      return
    }
    const payload = buffer.subarray(offset, offset + len)
    buffer = buffer.subarray(offset + len)
    console.log(`FRAME opcode=0x${opcode.toString(16)} fin=${fin} len=${len} :: ${opcode === 1 ? payload.toString('utf8') : '<binary>'}`)
  }
})
socket.on('close', () => {
  console.log('socket closed')
  listener.stop()
  asrServer.close()
  process.exit(0)
})

function pcm(seconds = 0.1) {
  const frames = Math.round(seconds * 16000)
  const out = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i += 1) out.writeInt16LE(Math.round(Math.sin(i / 10) * 9000), i * 2)
  return out
}

async function start() {
  sendFrame(0x1, Buffer.from(JSON.stringify({ type: 'start', sampleRate: 16000, channels: 1, transcribe: true })))
  for (let i = 0; i < 3; i += 1) sendFrame(0x2, pcm(0.1))
  sendFrame(0x1, Buffer.from(JSON.stringify({ type: 'end' })))
  setTimeout(() => {
    console.log('--- relay info ---', JSON.stringify(relay.info(), null, 2))
    socket.destroy()
  }, 3000)
}
