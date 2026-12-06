// End-to-end test of the WebSocket relay: a real listener, a real hand-rolled WS
// client streaming s16le PCM, a fake HTTP speech-to-text endpoint behind it.
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-listen-relay-'))
process.env.DSH_LISTEN_HOME = home

const load = (name) => import(pathToFileURL(path.join(here, '..', 'lib', name)).href)
const { createRelay } = await load('relay.mjs')
const { createWsServer } = await load('ws-server.mjs')
const { createAsr } = await load('asr/service.mjs')

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const results = []
function check(name, ok, detail) {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

// ---------------------------------------------------------------- fake ASR
const seen = []
const asrServer = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    seen.push({ url: req.url, bytes: body.length, type: req.headers['content-type'] })
    if (req.method === 'GET') {
      res.writeHead(200).end('{"ok":true}')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ text: '中继听到了这句话。', model: 'stub' }))
  })
})
await new Promise((resolve) => asrServer.listen(0, '127.0.0.1', resolve))
const asrPort = asrServer.address().port

const asr = createAsr({ logger: { info() {}, warn() {} } })
asr.write({ provider: 'openai', baseUrl: `http://127.0.0.1:${asrPort}`, model: 'whisper-1' })

// ---------------------------------------------------------------- relay + listener
const relay = createRelay({ asr, config: { wsMaxClients: 2, maxPcmBytes: 4 * 1024 * 1024, pcmIdleMs: 10_000 }, logger: { info() {}, warn() {} } })
const listener = createWsServer({ relay, host: '127.0.0.1', logger: { info() {}, warn: (...a) => console.log('  [ws warn]', ...a) } })
const started = await listener.start(0)
check('listener started on a port', started.running === true && started.port > 0, `port ${started.port}`)

const base = `ws://127.0.0.1:${started.port}/`

// ---------------------------------------------------------------- ws client
/** One correctly framed client→server message: masked, with the real header. */
function sendFrame(socket, opcode, payload) {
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

function pcm(seconds, sampleRate = 16_000, frequency = 440) {
  const frames = Math.round(seconds * sampleRate)
  const out = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i += 1) {
    const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.3
    out.writeInt16LE(Math.round(value * 32767), i * 2)
  }
  return out
}

function connect(url) {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64')
    const socket = net.connect(Number(target.port), target.hostname, () => {
      socket.write([
        `GET ${target.pathname} HTTP/1.1`,
        `Host: ${target.hostname}:${target.port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'))
    })
    let handshaken = false
    let buffer = Buffer.alloc(0)
    const messages = []
    const waiters = []

    function deliver(text) {
      messages.push(JSON.parse(text))
      for (const waiter of [...waiters]) {
        const match = messages.find(waiter.predicate)
        if (match) {
          waiters.splice(waiters.indexOf(waiter), 1)
          waiter.resolve(match)
        }
      }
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
        if (opcode === 0x1) deliver(payload.toString('utf8'))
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
        const head = text.slice(0, end + 4)
        if (!/^HTTP\/1\.1 101 /.test(head)) {
          reject(new Error(`upgrade refused: ${head.split('\r\n')[0]}`))
          socket.destroy()
          return
        }
        handshaken = true
        buffer = Buffer.concat([buffer, chunk]).subarray(Buffer.byteLength(text.slice(0, end + 4), 'latin1'))
        parseFrames()
        resolve({
          socket,
          messages,
          sendText(text2) {
            sendFrame(socket, 0x1, Buffer.from(String(text2), 'utf8'))
          },
          sendBinary(payload) {
            sendFrame(socket, 0x2, payload)
          },
          wait(predicate, timeoutMs = 8000) {
            const found = messages.find(predicate)
            if (found) return Promise.resolve(found)
            return new Promise((resolveWait) => {
              const timer = setTimeout(() => resolveWait(null), timeoutMs)
              waiters.push({ predicate, resolve: (value) => { clearTimeout(timer); resolveWait(value) } })
            })
          },
        })
        return
      }
      buffer = Buffer.concat([buffer, chunk])
      parseFrames()
    })
    socket.on('error', (error) => reject(error))
  })
}

// ---------------------------------------------------------------- 1. transcript round trip
const client = await connect(base)
const ready = await client.wait((m) => m.type === 'ready')
check('ready frame arrives', Boolean(ready), ready ? ready.id : 'none')
client.sendText(JSON.stringify({ type: 'start', sampleRate: 16000, channels: 1, transcribe: true, language: 'zh' }))
const startedFrame = await client.wait((m) => m.type === 'started')
check('start acknowledged with the declared rate', startedFrame && startedFrame.sampleRate === 16000, JSON.stringify(startedFrame))
for (let i = 0; i < 6; i += 1) client.sendBinary(pcm(0.05))
const ack = await client.wait((m) => m.type === 'ack')
check('acks report received bytes', Boolean(ack) && ack.bytes > 0, ack ? `${ack.bytes} bytes` : 'none')
client.sendText(JSON.stringify({ type: 'end' }))
const transcript = await client.wait((m) => m.type === 'transcript', 10_000)
check('transcript comes back over the same socket', Boolean(transcript) && transcript.text === '中继听到了这句话。', transcript ? transcript.text : 'none')
check('transcript names the provider and model', transcript && transcript.provider === 'openai' && transcript.model === 'whisper-1', transcript ? `${transcript.provider}/${transcript.model}` : '')
check('the HTTP backend was actually called', seen.some((entry) => entry.url === '/v1/audio/transcriptions' && entry.bytes > 44), JSON.stringify(seen.at(-1) ?? {}))
check('the WAV sent upstream is a multipart upload', seen.some((entry) => /multipart/.test(entry.type ?? '')), seen.at(-1)?.type ?? '')
check('relay remembers the last transcript', relay.info().last && relay.info().last.text === '中继听到了这句话。', relay.info().last?.text ?? '')
check('relay counted the stream', relay.info().totalStreams === 1 && relay.info().totalBytes > 1000, `${relay.info().totalStreams} streams / ${relay.info().totalBytes} bytes`)
client.socket.destroy()
await delay(200)

// ---------------------------------------------------------------- 2. transcribe:false only relays
const quiet = await connect(base)
await quiet.wait((m) => m.type === 'ready')
quiet.sendText(JSON.stringify({ type: 'start', sampleRate: 16000, channels: 1, transcribe: false }))
for (let i = 0; i < 4; i += 1) quiet.sendBinary(pcm(0.05))
quiet.sendText(JSON.stringify({ type: 'end' }))
const relayed = await quiet.wait((m) => m.type === 'relayed' || m.type === 'transcript', 6000)
check('transcribe:false answers with relayed, not transcript', relayed && relayed.type === 'relayed', relayed ? relayed.type : 'none')
check('no second HTTP call for a relay-only stream', seen.filter((entry) => entry.url === '/v1/audio/transcriptions').length === 1, `${seen.length} HTTP hits`)
quiet.socket.destroy()
await delay(200)

// ---------------------------------------------------------------- 3. too-short stream is reported, not transcribed
const tiny = await connect(base)
await tiny.wait((m) => m.type === 'ready')
tiny.sendText(JSON.stringify({ type: 'start', sampleRate: 16000, channels: 1, transcribe: true }))
tiny.sendBinary(Buffer.alloc(64))
tiny.sendText(JSON.stringify({ type: 'end' }))
const empty = await tiny.wait((m) => m.type === 'empty', 5000)
check('a too-short stream is refused explicitly', Boolean(empty), empty ? `${empty.bytes} bytes` : 'none')
tiny.socket.destroy()
await delay(200)

// ---------------------------------------------------------------- 4. abort drops without transcribing
const httpBefore = seen.length
const abortedClient = await connect(base)
await abortedClient.wait((m) => m.type === 'ready')
abortedClient.sendText(JSON.stringify({ type: 'start', sampleRate: 16000, channels: 1, transcribe: true }))
for (let i = 0; i < 3; i += 1) abortedClient.sendBinary(pcm(0.05))
abortedClient.sendText(JSON.stringify({ type: 'abort' }))
const aborted = await abortedClient.wait((m) => m.type === 'aborted', 5000)
check('abort is acknowledged', Boolean(aborted), aborted ? `${aborted.bytes} bytes dropped` : 'none')
check('abort makes no HTTP call', seen.length === httpBefore, `${seen.length - httpBefore} extra calls`)
abortedClient.socket.destroy()
await delay(200)

// ---------------------------------------------------------------- 5. listener controls
const info = relay.info()
check('relay info lists no live clients after disconnects', info.clients === 0, `${info.clients}`)
const stopped = listener.stop()
check('listener stops', stopped.running === false, JSON.stringify({ running: stopped.running }))
const restarted = await listener.start(0)
check('listener restarts on a fresh port', restarted.running === true && restarted.port > 0, `port ${restarted.port}`)

listener.stop()
asrServer.close()
const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed · temp home ${home}`)
process.exit(failed.length === 0 ? 0 : 1)
