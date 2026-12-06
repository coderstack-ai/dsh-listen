// Runs the REAL lib/client.js in Node against fake Web Audio + a fake microphone,
// so the capture path (session assembly, gain, silence cut, resample to 16 kHz,
// WAV encode, base64, reported facts) is exercised without a browser or hardware.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.resolve(here, '..', 'lib', 'client.js')
const source = fs.readFileSync(clientPath, 'utf8')

const results = []
function check(name, ok, detail) {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

// ---------------------------------------------------------------- fakes
const SAMPLE_RATE = 48_000
const BLOCK = 4096

function makeBlock(amplitude, phaseRef) {
  const data = new Float32Array(BLOCK)
  const step = (2 * Math.PI * 440) / SAMPLE_RATE
  for (let i = 0; i < BLOCK; i += 1) {
    phaseRef.value += step
    data[i] = Math.sin(phaseRef.value) * amplitude
  }
  return data
}

const fake = { scriptNode: null, gainNode: null, analyser: null, phase: { value: 0 } }

class FakeAudioContext {
  constructor() {
    this.sampleRate = SAMPLE_RATE
    this.state = 'running'
    this.destination = { connect() {}, disconnect() {} }
  }

  createMediaStreamSource() {
    return { connect() {}, disconnect() {} }
  }

  createAnalyser() {
    const analyser = {
      fftSize: 2048,
      smoothingTimeConstant: 0,
      connect() {},
      disconnect() {},
      getFloatTimeDomainData(buffer) {
        for (let i = 0; i < buffer.length; i += 1) buffer[i] = 0
      },
    }
    fake.analyser = analyser
    return analyser
  }

  createScriptProcessor() {
    const node = {
      connect() {},
      disconnect() {},
      onaudioprocess: null,
    }
    fake.scriptNode = node
    return node
  }

  createGain() {
    const node = { gain: { value: 0 }, connect() {}, disconnect() {} }
    fake.gainNode = node
    return node
  }

  resume() {
    return Promise.resolve()
  }
}

const tracks = [{ readyState: 'live', stop() { this.readyState = 'ended' }, addEventListener() {} }]
const fakeStream = {
  getTracks: () => tracks,
  getAudioTracks: () => tracks,
}

const store = new Map()
/** Fake WebSocket: records what the engine sends, answers `end` with a transcript. */
const sockets = []
class FakeWebSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.binaryType = 'blob'
    sockets.push(this)
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }

  send(data) {
    this.sent.push(data)
    if (typeof data === 'string' && data.includes('"end"')) {
      setTimeout(() => {
        this.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: 'WS 说：你好。', provider: 'openai', model: 'whisper-1', serviceMs: 120 }) })
      }, 5)
    }
  }

  close() {
    this.readyState = 3
    this.onclose?.()
  }
}

const windowStub = {
  AudioContext: FakeAudioContext,
  WebSocket: FakeWebSocket,
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  },
  setInterval: (...args) => setInterval(...args),
  clearInterval: (id) => clearInterval(id),
  setTimeout: (...args) => setTimeout(...args),
  clearTimeout: (id) => clearTimeout(id),
  btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
  atob: (value) => Buffer.from(value, 'base64').toString('binary'),
  URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
  __ModuleLoader__: { load: (definition) => { window.__loaded = definition } },
}

globalThis.window = windowStub
globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' }
// Node 24 declares `navigator` as a getter-only global, so define it.
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    mediaDevices: {
      enumerateDevices: async () => ([
        { kind: 'audioinput', deviceId: 'default', label: 'Fake Mic (default)', groupId: 'g1' },
        { kind: 'audioinput', deviceId: 'mic-1', label: 'Fake USB Mic', groupId: 'g1' },
        { kind: 'audiooutput', deviceId: 'spk', label: 'Speakers', groupId: 'g2' },
      ]),
      getUserMedia: async () => fakeStream,
    },
  },
})
globalThis.fetch = async (url) => ({
  ok: false,
  status: 404,
  json: async () => ({ error: 'not in this test' }),
})

// A React shim: this test never mounts a component, only the engine.
const ReactShim = {
  createElement: () => null,
  useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value }),
}

// ---------------------------------------------------------------- load
// eslint-disable-next-line no-new-func
new Function('window', 'document', 'navigator', 'fetch', 'require', source)(
  windowStub, globalThis.document, globalThis.navigator, globalThis.fetch,
  (name) => (name === 'react' ? ReactShim : {}),
)

const loaded = window.__loaded
check('module registered under dsh-listen', loaded && loaded.id === 'dsh-listen', loaded && loaded.id)
const client = loaded.factory((name) => (name === 'react' ? ReactShim : {}))
check('exposes apply + engine', typeof client.apply === 'function' && Boolean(client.engine), typeof client.apply)
client.apply({ logger: { warn() {} } })

const engine = client.engine
await engine.refreshDevices()
check('two input devices listed', engine.state.devices.length === 2, JSON.stringify(engine.state.devices.map((d) => d.label)))
check('output device filtered out', engine.state.devices.every((d) => !/Speakers/.test(d.label)), '')
check('permission granted', engine.state.permission === 'granted', engine.state.permission)

/** Feed the engine's ScriptProcessor for one capture. Returns the block count. */
function feed(amplitude, totalMs, stopWhenDone) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let blocks = 0
    const timer = setInterval(() => {
      const node = fake.scriptNode
      if (!node || typeof node.onaudioprocess !== 'function') {
        if (Date.now() - startedAt > 2000) {
          clearInterval(timer)
          resolve(blocks)
        }
        return
      }
      const data = makeBlock(amplitude, fake.phase)
      node.onaudioprocess({ inputBuffer: { getChannelData: () => data } })
      blocks += 1
      if (stopWhenDone && stopWhenDone()) {
        clearInterval(timer)
        resolve(blocks)
        return
      }
      if (Date.now() - startedAt >= totalMs) {
        clearInterval(timer)
        resolve(blocks)
      }
    }, (BLOCK / SAMPLE_RATE) * 1000)
  })
}

// ---------------------------------------------------------------- record
const recording = engine.record({ seconds: 1.2, silenceMs: 0, threshold: -45, gain: 1 })
await feed(0.5, 1600, () => engine.state.capturing.active === false)
const clip = await recording
check('record resolved ok', clip.ok === true, clip.error)
check('clip is 16 kHz mono', clip.sampleRate === 16000 && clip.channels === 1, `${clip.sampleRate}/${clip.channels}`)
check('source rate reported', clip.sourceSampleRate === 48000, String(clip.sourceSampleRate))
check('duration ~1.2 s', clip.durationMs >= 1000 && clip.durationMs <= 1500, `${clip.durationMs} ms`)
check('level ~-9 dBFS for a 0.5 sine', clip.rmsDbfs > -11 && clip.rmsDbfs < -7, `${clip.rmsDbfs?.toFixed(2)} dBFS`)
check('not silent', clip.silent === false, '')

const wav = Buffer.from(clip.audioBase64, 'base64')
check('WAV header RIFF/WAVE', wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE', '')
check('WAV declared rate 16000', wav.readUInt32LE(24) === 16000, String(wav.readUInt32LE(24)))
check('WAV data length matches frames', wav.readUInt32LE(40) === wav.length - 44, `${wav.readUInt32LE(40)} vs ${wav.length - 44}`)
const frames = (wav.length - 44) / 2
check('resampled frame count plausible', Math.abs(frames - 16000 * 1.2) < 5000, `${frames} frames`)

// Zero crossings at 16 kHz should be about 2 * 440 Hz per second.
let crossings = 0
let previous = wav.readInt16LE(44)
for (let i = 1; i < frames; i += 1) {
  const value = wav.readInt16LE(44 + i * 2)
  if ((previous < 0 && value >= 0) || (previous >= 0 && value < 0)) crossings += 1
  previous = value
}
const seconds = frames / 16000
const measuredHz = crossings / 2 / seconds
check('tone survives resampling (~440 Hz)', Math.abs(measuredHz - 440) < 25, `${measuredHz.toFixed(1)} Hz`)

// ---------------------------------------------------------------- silence cut
const quiet = engine.record({ seconds: 5, silenceMs: 200, threshold: -40, gain: 1 })
const quietBlocks = await feed(0.0005, 3000, () => engine.state.capturing.active === false)
const quietClip = await quiet
check('silence cut ended early', quietClip.reason === 'silence', quietClip.reason)
check('silence cut is fast', quietClip.durationMs < 1500, `${quietClip.durationMs} ms after ${quietBlocks} blocks`)
check('silent flag set', quietClip.silent === true, `${quietClip.rmsDbfs?.toFixed(1)} dBFS`)
check('silent clip still encodes a WAV', Buffer.from(quietClip.audioBase64, 'base64').length > 44, '')

// ---------------------------------------------------------------- level
const levelPromise = engine.level({ seconds: 0.6, gain: 1, threshold: -45 })
await feed(0.25, 900, () => engine.state.capturing.active === false)
const level = await levelPromise
check('level sampling returns a reading', level.level && Number.isFinite(level.level.dbfs), JSON.stringify(level.level && { dbfs: level.level.dbfs }))
check('level of 0.25 sine ~-15 dBFS', level.level.dbfs > -17 && level.level.dbfs < -13, `${level.level.dbfs?.toFixed(2)}`)

// ---------------------------------------------------------------- stop
const running = engine.record({ seconds: 10, silenceMs: 0, threshold: -45, gain: 1 })
await feed(0.3, 400, () => false)
const stopped = await engine.stop()
const stoppedClip = await running
check('stop reports stopped', stopped.stopped === true, JSON.stringify(stopped))
check('stop ends the recording early', stoppedClip.durationMs < 2000, `${stoppedClip.durationMs} ms`)

// ---------------------------------------------------------------- selection
const picked = await engine.selectDevice('usb')
check('select by label substring', picked.selected === 'mic-1', picked.selectedLabel)
let badPick = ''
try {
  await engine.selectDevice('no such mic')
} catch (error) {
  badPick = error.message
}
check('unknown device explains itself', /没有叫/.test(badPick), badPick)

// ---------------------------------------------------------------- ws streaming
engine.setStreamTarget({ enabled: true, url: 'ws://127.0.0.1:8766/', localUrl: 'ws://127.0.0.1:8766/' })
check('stream target understood as local', engine.state.stream.enabled === true && engine.state.stream.local === true, JSON.stringify({ enabled: engine.state.stream.enabled, local: engine.state.stream.local }))

const streamed = engine.record({ seconds: 1, silenceMs: 0, threshold: -45, gain: 1, transcribe: true })
await feed(0.4, 1300, () => engine.state.capturing.active === false)
const streamClip = await streamed
check('capture still returns a WAV while streaming', streamClip.ok === true && streamClip.bytes > 20000, `${streamClip.bytes} bytes`)

const socket = sockets.at(-1)
check('a relay socket was opened', Boolean(socket) && socket.url === 'ws://127.0.0.1:8766/', socket ? socket.url : 'none')
const texts = (socket?.sent ?? []).filter((entry) => typeof entry === 'string')
const binaries = (socket?.sent ?? []).filter((entry) => typeof entry !== 'string')
const startFrame = texts.length > 0 ? JSON.parse(texts[0]) : null
check('start frame declares 16 kHz s16le', startFrame && startFrame.type === 'start' && startFrame.sampleRate === 16000 && startFrame.channels === 1 && startFrame.transcribe === true, JSON.stringify(startFrame))
const streamedBytes = binaries.reduce((sum, entry) => sum + entry.length, 0)
// What the relay received must be the same audio the WAV holds (header is 44 bytes).
const wavDataBytes = streamClip.bytes - 44
check('streamed PCM matches the saved WAV', Math.abs(streamedBytes - wavDataBytes) < 4000, `${streamedBytes} streamed vs ${wavDataBytes} in the WAV, ${binaries.length} frames`)
check('end frame was sent last', texts.at(-1) === '{"type":"end"}', texts.at(-1))
check('relay transcript comes back on the record result', streamClip.streamTranscript === 'WS 说：你好。', streamClip.streamTranscript ?? 'none')
check('stream facts carried with it', streamClip.stream && streamClip.stream.provider === 'openai', JSON.stringify(streamClip.stream))
check('socket closed after the capture', socket.readyState === 3, String(socket.readyState))
check('stream state remembers the text', engine.state.stream.text === 'WS 说：你好。', engine.state.stream.text)

// A silent capture must abort the relay rather than buy a transcript.
const quietStream = engine.record({ seconds: 0.6, silenceMs: 0, threshold: -60, gain: 1, transcribe: true })
await feed(0.0005, 900, () => engine.state.capturing.active === false)
const quietStreamClip = await quietStream
const quietSocket = sockets.at(-1)
const quietTexts = (quietSocket?.sent ?? []).filter((entry) => typeof entry === 'string')
check('silent capture aborts the relay', quietTexts.at(-1) === '{"type":"abort"}', quietTexts.at(-1))
check('silent capture keeps no transcript', quietStreamClip.streamTranscript === undefined, String(quietStreamClip.streamTranscript))

// ---------------------------------------------------------------- no hardware
navigator.mediaDevices.getUserMedia = async () => {
  const error = new Error('Requested device not found')
  error.name = 'NotFoundError'
  throw error
}
let noMic = ''
try {
  await engine.record({ seconds: 1, silenceMs: 0, threshold: -45, gain: 1 })
} catch (error) {
  noMic = error.message
}
check('missing microphone explains itself', /没有给出可用的录音设备/.test(noMic), noMic)

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length === 0 ? 0 : 1)
