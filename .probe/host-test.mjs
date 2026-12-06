// Headless test of the Host half: a fake page answers bridge commands, a fake
// OpenAI-compatible endpoint answers transcription. Nothing touches DSH.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-listen-test-'))
process.env.DSH_LISTEN_HOME = home

const { createBridge } = await import('../lib/bridge.mjs')
const { createRecorder } = await import('../lib/record.mjs')
const { createAsr } = await import('../lib/asr/service.mjs')
const { wavInfo } = await import('../lib/wav.mjs')

function toneWav(seconds = 1, sampleRate = 16000, amplitude = 0.3) {
  const frames = Math.round(seconds * sampleRate)
  const bytes = Buffer.alloc(44 + frames * 2)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(36 + frames * 2, 4)
  bytes.write('WAVE', 8, 'ascii')
  bytes.write('fmt ', 12, 'ascii')
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 'ascii')
  bytes.writeUInt32LE(frames * 2, 40)
  for (let i = 0; i < frames; i += 1) {
    const value = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude
    bytes.writeInt16LE(Math.round(value * 32767), 44 + i * 2)
  }
  return bytes
}

// ---- a fake page: polls the bridge and answers every command
const bridge = createBridge({ pollWaitMs: 1000, resultTimeoutMs: 8000 })
let answered = 0
let pageAlive = true
async function fakePage() {
  while (pageAlive) {
    const answer = await bridge.poll(500, 'page-1', Date.now())
    for (const command of answer.cmds ?? []) {
      if (command.op === 'record') {
        const wav = toneWav(Math.min(1, Number(command.payload.seconds) || 1))
        bridge.settle({
          cmdId: command.id,
          ok: true,
          data: {
            ok: true,
            audioBase64: wav.toString('base64'),
            durationMs: 1000,
            bytes: wav.length,
            sampleRate: 16000,
            channels: 1,
            sourceSampleRate: 48000,
            rmsDbfs: -12.5,
            peakDbfs: -3.1,
            silent: false,
            deviceLabel: 'Fake Mic',
            reason: 'time',
          },
        })
      } else if (command.op === 'level') {
        bridge.settle({ cmdId: command.id, ok: true, data: { ok: true, level: { dbfs: -33.2, peakDbfs: -20, silent: false } } })
      } else if (command.op === 'refresh') {
        bridge.settle({ cmdId: command.id, ok: true, data: { devices: 2, selected: 'default', permission: 'granted' } })
      } else {
        bridge.settle({ cmdId: command.id, ok: false, error: `unknown op ${command.op}` })
      }
      answered += 1
    }
    bridge.noteState({
      devices: [{ deviceId: 'default', label: 'Fake Mic', groupId: '', virtual: false }],
      selected: 'default',
      selectedLabel: 'Fake Mic',
      permission: 'granted',
      level: { dbfs: -33.2, peakDbfs: -20, silent: false },
      capturing: { active: false },
      last: null,
      sourceRate: 48000,
    }, 'page-1')
  }
}
const page = fakePage()

const config = {
  maxSeconds: 30,
  defaultGain: 1,
  silenceMs: 900,
  silenceThreshold: -45,
  maxAudioBytes: 32 * 1024 * 1024,
  outputDir: path.join(home, 'audio'),
}
const logger = { info: () => {}, warn: (...args) => console.log('  [warn]', ...args) }
const recorder = createRecorder({ bridge, config, logger })

const results = []
function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

// 1. record one second and land a real file
const recorded = await recorder.record({ seconds: 2 })
check('record returns ok', recorded.ok === true, recorded.error)
check('record wrote a file', Boolean(recorded.path) && fs.existsSync(recorded.path), recorded.path)
const info = recorded.wavInfo ?? wavInfo(fs.readFileSync(recorded.path))
check('wav is 16 kHz mono', info && info.sampleRate === 16000 && info.channels === 1, JSON.stringify(info && { rate: info.sampleRate, ch: info.channels }))
check('wav duration ~1 s', info && Math.abs((info.durationMs ?? 0) - 1000) < 60, `${info?.durationMs} ms`)
check('level facts carried', recorded.rmsDbfs === -12.5 && recorded.peakDbfs === -3.1, `${recorded.rmsDbfs}/${recorded.peakDbfs}`)
check('page answered commands', answered >= 1, `${answered}`)

// 2. a page that is not connected is reported, not guessed
const disconnected = createRecorder({ bridge: createBridge({ pollWaitMs: 500 }), config, logger })
const lonely = await disconnected.record({ seconds: 1 })
check('no page => clear error', lonely.ok === false && /网页端没有连上/.test(lonely.error), lonely.error)

// 3. the ASR half against a fake OpenAI-compatible endpoint
const received = []
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    received.push({ url: req.url, method: req.method, auth: req.headers.authorization, bytes: body.length })
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    if (!/multipart\/form-data/.test(req.headers['content-type'] || '')) {
      res.writeHead(400).end('not multipart')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ text: '你好，我听得到。', segments: [{ text: '你好，' }, { text: '我听得到。' }] }))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const asr = createAsr({ logger })
asr.write({ provider: 'openai', baseUrl: `http://127.0.0.1:${port}`, model: 'whisper-1', language: 'zh' })
const heard = await asr.transcribeFile(recorded.path)
check('transcribe returns text', heard.text === '你好，我听得到。', heard.text)
check('transcribe used configured model', heard.model === 'whisper-1', heard.model)
check('multipart reached the endpoint', received.some((entry) => entry.method === 'POST' && entry.bytes > 1000), JSON.stringify(received.at(-1)))
check('endpoint path defaulted', received.some((entry) => entry.url === '/v1/audio/transcriptions'), received.at(-1)?.url)

// 4. reachability probe
const status = await asr.status()
check('probe reachable', status.reachable === true, `status ${status.status ?? '-'} ${status.error ?? ''}`)

// 5. misconfiguration is reported, not thrown as a crash
const asrBad = createAsr({ logger })
asrBad.write({ baseUrl: 'http://127.0.0.1:1' })
const badStatus = await asrBad.status()
check('unreachable endpoint reported', badStatus.reachable === false && Boolean(badStatus.error), badStatus.error)
let badTranscribe = ''
try {
  await asrBad.transcribeFile(recorded.path)
} catch (error) {
  badTranscribe = error.message
}
check('transcribe failure explains itself', /连不上转写服务/.test(badTranscribe), badTranscribe)

// 6. provider=none is refused with instructions
asr.write({ provider: 'none' })
let noneError = ''
try {
  await asr.transcribeFile(recorded.path)
} catch (error) {
  noneError = error.message
}
check('provider none explains itself', /转写服务已关闭/.test(noneError), noneError)

// 7. token masking round trip
asr.write({ provider: 'openai', token: 'secret-token' })
const described = asr.describe()
check('token masked in describe', described.token === '***' && described.hasToken === true, described.token)
asr.write({ token: '***' })
check('mask sent back keeps token', asr.describe().hasToken === true, 'kept')

pageAlive = false
server.close()
bridge.dispose()
const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed · temp home ${home}`)
process.exit(failed.length === 0 ? 0 : 1)
