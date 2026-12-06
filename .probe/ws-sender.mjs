// Drive the live relay: connect to ws://127.0.0.1:8766/, stream 1 s of 440 Hz
// s16le PCM, and print every frame the relay answers with.
import net from 'node:net'
import crypto from 'node:crypto'

const url = new URL(process.argv[2] || 'ws://127.0.0.1:8766/')
const seconds = Number(process.argv[3] || 1)
const transcribe = process.argv[4] !== 'norelay'

const socket = net.connect(Number(url.port || 80), url.hostname, () => {
  socket.write([
    `GET ${url.pathname} HTTP/1.1`,
    `Host: ${url.hostname}:${url.port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
    'Sec-WebSocket-Version: 13',
    '',
    '',
  ].join('\r\n'))
})

let handshaken = false
let buffer = Buffer.alloc(0)
const startedAt = Date.now()

function sendFrame(opcode, payload) {
  const mask = crypto.randomBytes(4)
  let header
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  const masked = Buffer.alloc(payload.length)
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3]
  socket.write(Buffer.concat([header, mask, masked]))
}

function parseFrames() {
  for (;;) {
    if (buffer.length < 2) return
    const opcode = buffer[0] & 0x0f
    let length = buffer[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (buffer.length < 4) return
      length = buffer.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (buffer.length < 10) return
      length = Number(buffer.readBigUInt64BE(2))
      offset = 10
    }
    if (buffer.length < offset + length) return
    const payload = buffer.subarray(offset, offset + length)
    buffer = buffer.subarray(offset + length)
    if (opcode === 0x1) console.log('<-', payload.toString('utf8'))
    else if (opcode === 0x8) {
      console.log('<- close')
      socket.end()
    } else if (opcode === 0x9) sendFrame(0xA, payload)
  }
}

socket.on('data', (chunk) => {
  if (!handshaken) {
    const text = chunk.toString('latin1')
    const end = text.indexOf('\r\n\r\n')
    if (end === -1) {
      buffer = Buffer.concat([buffer, chunk])
      return
    }
    console.log('<-', text.slice(0, text.indexOf('\r\n')))
    handshaken = true
    buffer = Buffer.concat([buffer, chunk]).subarray(Buffer.byteLength(text.slice(0, end + 4), 'latin1'))
    parseFrames()
    void stream()
    return
  }
  buffer = Buffer.concat([buffer, chunk])
  parseFrames()
})
socket.on('close', () => {
  console.log(`closed after ${Date.now() - startedAt} ms`)
  process.exit(0)
})
socket.on('error', (error) => {
  console.log('error:', error.message)
  process.exit(1)
})

function pcm(chunkSeconds, beginSeconds) {
  const frames = Math.round(16000 * chunkSeconds)
  const out = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i += 1) {
    const t = beginSeconds + i / 16000
    out.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * t) * 0.3 * 32767), i * 2)
  }
  return out
}

async function stream() {
  sendFrame(0x1, Buffer.from(JSON.stringify({ type: 'start', sampleRate: 16000, channels: 1, transcribe, language: 'zh' })))
  const chunk = 0.1
  const total = Math.round(seconds / chunk)
  for (let i = 0; i < total; i += 1) {
    sendFrame(0x2, pcm(chunk, i * chunk))
    await new Promise((r) => setTimeout(r, chunk * 1000))
  }
  sendFrame(0x1, Buffer.from(JSON.stringify({ type: 'end' })))
  setTimeout(() => socket.end(), 6000)
}
