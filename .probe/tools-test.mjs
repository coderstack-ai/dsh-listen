// Exercises every tool definition from lib/tools.mjs with fakes: schema, execute
// and the transcript render, so a typo in a render path cannot hide until an agent
// calls it.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { createTools } = await import(pathToFileURL(path.join(here, '..', 'lib', 'tools.mjs')).href)

const results = []
function check(name, ok, detail) {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const state = {
  devices: [{ deviceId: 'default', label: '系统默认输入', groupId: '', virtual: false, placeholder: true }],
  selected: 'default',
  selectedLabel: '系统默认输入',
  permission: 'granted',
  level: { dbfs: -33.2, peakDbfs: -20.1, silent: false, at: Date.now() },
  capturing: { active: false, mode: '', startedAt: 0, ms: 0 },
  last: { durationMs: 1500, bytes: 48000, rmsDbfs: -30, silent: false, at: Date.now() },
  sourceRate: 48000,
  error: '',
}
const bridge = {
  snapshot: () => ({ connected: true, state, pageSeenMsAgo: 120, lastPollMsAgo: 120, queuedCommands: 0 }),
  call: async (op) => {
    if (op === 'level') return { ok: true, level: { dbfs: -28.4, peakDbfs: -12.1, silent: false } }
    return { ok: true }
  },
}
const recorded = {
  ok: true,
  path: 'C:\\Users\\me\\.dsh\\dsh-listen\\audio\\listen-20261206-104954-139.wav',
  name: 'listen-20261206-104954-139.wav',
  bytes: 96_000,
  sampleRate: 16000,
  channels: 1,
  durationMs: 3000,
  rmsDbfs: -28.5,
  peakDbfs: -9.2,
  silent: false,
  device: '系统默认输入',
  planned: { seconds: 5, silenceMs: 900, threshold: -45, gain: 1, sampleRate: 16000, channels: 1 },
  connected: true,
  devices: state.devices,
  selected: 'default',
  selectedLabel: '系统默认输入',
  permission: 'granted',
  level: state.level,
  capturing: { active: false },
  last: null,
}
const recorder = {
  record: async () => recorded,
  stop: async () => ({ ok: true, stopped: true, connected: true }),
  audioDir: () => 'C:\\Users\\me\\.dsh\\dsh-listen\\audio',
}
const described = {
  provider: 'openai',
  baseUrl: 'http://127.0.0.1:8080',
  path: '',
  token: '***',
  hasToken: true,
  model: '',
  language: 'zh',
  prompt: '',
  responseFormat: 'json',
  timeoutMs: 60000,
  outputDir: 'C:\\Users\\me\\.dsh\\dsh-listen\\transcripts',
  archive: false,
  file: 'C:\\Users\\me\\.dsh\\dsh-listen\\config.json',
  endpoint: { provider: 'openai', label: 'OpenAI 兼容', baseUrl: 'http://127.0.0.1:8080', path: '/v1/audio/transcriptions', url: 'http://127.0.0.1:8080/v1/audio/transcriptions', model: 'whisper-1', auth: 'bearer' },
}
const asr = {
  describe: () => described,
  write: (fields) => ({ applied: fields, ignored: [], config: described }),
  transcribeFile: async () => ({ text: '你好，我听得到。', provider: 'openai', model: 'whisper-1', endpoint: described.endpoint.url, language: 'zh', ms: 220, audioPath: recorded.path, archived: null, bytes: 96_000 }),
}

const config = { maxSeconds: 120, defaultGain: 1, silenceMs: 900, silenceThreshold: -45, wsPath: '/dsh-listen-api/ws' }
const relay = {
  info: () => ({
    clients: 1,
    totalBytes: 9600,
    totalStreams: 1,
    last: { text: '中继最近一次转写', at: new Date().toISOString(), provider: 'openai', model: 'whisper-1' },
    detail: [{ id: 'w1', remote: '127.0.0.1', bytes: 9600, chunks: 6, sampleRate: 16000, channels: 1, transcribe: true, ms: 300 }],
  }),
  size: () => 1,
  stopAll: () => ({ stopped: 1 }),
}
const wsServer = {
  status: () => ({ running: true, host: '127.0.0.1', port: 8766, url: 'ws://127.0.0.1:8766/', clients: 1, error: null }),
  start: async () => ({ ok: true, running: true, url: 'ws://127.0.0.1:8766/', port: 8766 }),
  stop: () => ({ ok: true, running: false }),
}
const tools = createTools(config, recorder, { bridge, asr, relay, wsServer })
const byName = new Map(tools.map((tool) => [tool.name, tool]))

const expected = [
  'listen_devices', 'listen_select_device', 'listen_level', 'listen_record', 'listen_hear',
  'listen_transcribe', 'listen_stop', 'listen_status', 'listen_ws', 'listen_config',
]
check('all ten tools registered', expected.every((name) => byName.has(name)) && tools.length === 10,
  `${tools.length}: ${tools.map((tool) => tool.name).join(', ')}`)

for (const tool of tools) {
  const schemaOk = tool.parameters && tool.parameters.type === 'object' && tool.parameters.properties
  check(`${tool.name} has a parameter schema`, Boolean(schemaOk), '')
  check(`${tool.name} has an output schema + render`, Boolean(tool.output && tool.output.schema && typeof tool.output.render === 'function'), '')
}

// Execute each tool and render its result: a render that throws would surface here.
const cases = [
  ['listen_devices', {}],
  ['listen_select_device', { device: 'default' }],
  ['listen_level', { seconds: 0.5 }],
  ['listen_record', { seconds: 2 }],
  ['listen_hear', { seconds: 3, language: 'zh' }],
  ['listen_transcribe', { path: recorded.path }],
  ['listen_stop', {}],
  ['listen_status', {}],
  ['listen_ws', { action: 'info' }],
  ['listen_ws', { action: 'start', port: 8766 }],
  ['listen_ws', { action: 'stop' }],
  ['listen_ws', { action: 'kick' }],
  ['listen_config', { action: 'get' }],
  ['listen_config', { action: 'set', fields: { baseUrl: 'http://127.0.0.1:9000' } }],
]

for (const [name, args] of cases) {
  const tool = byName.get(name)
  let value
  try {
    value = await tool.execute(args, {})
  } catch (error) {
    check(`${name} execute`, false, error.message)
    continue
  }
  check(`${name} execute`, value !== undefined && value !== null, '')
  let rendered
  try {
    rendered = tool.output.render(args, value)
  } catch (error) {
    check(`${name} render`, false, error.message)
    continue
  }
  const text = Array.isArray(rendered) ? rendered.map((part) => part.text).join('') : String(rendered)
  check(`${name} render produces text`, typeof text === 'string' && text.length > 0, text.split('\n')[0])
  if (text.includes('undefined') || text.includes('NaN') || text.includes('[object Object]')) {
    check(`${name} render is clean`, false, text)
  }
}

// The hear render must actually show the transcript, not just the path.
const hear = byName.get('listen_hear')
const hearValue = await hear.execute({ seconds: 3 }, {})
const hearText = hear.output.render({}, hearValue).map((part) => part.text).join('')
check('listen_hear render shows the text', hearText.includes('你好，我听得到。'), hearText.split('\n')[0])
check('listen_hear render shows the recording', hearText.includes('listen-20261206'), '')

// Silence short-circuits transcription with a readable note.
const silentRecorder = {
  ...recorder,
  record: async () => ({ ...recorded, silent: true, rmsDbfs: -72, text: undefined }),
}
const silentTools = new Map(createTools(config, silentRecorder, { bridge, asr }).map((tool) => [tool.name, tool]))
const silentValue = await silentTools.get('listen_hear').execute({ seconds: 3 }, {})
check('silent capture skips transcription', silentValue.skipped === true && silentValue.text === '', JSON.stringify({ skipped: silentValue.skipped }))
const silentText = silentTools.get('listen_hear').output.render({}, silentValue).map((part) => part.text).join('')
check('silent capture says so', /没有说话声/.test(silentText), silentText)

// A service failure keeps the recording and explains the next step.
const failingAsr = {
  ...asr,
  transcribeFile: async () => { throw new Error('连不上转写服务 http://127.0.0.1:1/v1/audio/transcriptions：fetch failed') },
}
const failTools = new Map(createTools(config, recorder, { bridge, asr: failingAsr }).map((tool) => [tool.name, tool]))
const failValue = await failTools.get('listen_hear').execute({ seconds: 2 }, {})
check('transcription failure keeps the path', failValue.ok === false && Boolean(failValue.path), failValue.path)
check('transcription failure suggests a retry', /listen_transcribe/.test(failValue.hint ?? ''), failValue.hint)

// When the relay already answered over the WebSocket, no second HTTP call happens.
const wsRecorder = {
  ...recorder,
  record: async () => ({
    ...recorded,
    streamTranscript: '中继听到的句子。',
    stream: { type: 'transcript', provider: 'openai', model: 'whisper-1', serviceMs: 90, url: 'ws://127.0.0.1:8766/', bytes: 9600 },
  }),
}
const wsTools = new Map(createTools(config, wsRecorder, { bridge, asr: failingAsr, relay, wsServer }).map((tool) => [tool.name, tool]))
const wsValue = await wsTools.get('listen_hear').execute({ seconds: 2 }, {})
check('relay transcript wins over a host HTTP call', wsValue.via === 'ws' && wsValue.text === '中继听到的句子。', `${wsValue.via}: ${wsValue.text}`)
const wsText = wsTools.get('listen_hear').output.render({}, wsValue).map((part) => part.text).join('')
check('render names the WS relay', /WS 中继/.test(wsText), wsText.split('\n')[0])

// No page: the tools explain the bridge instead of failing silently.
const offline = new Map(createTools(config, { ...recorder, record: async () => ({ ok: false, error: '网页端没有连上', connected: false, devices: [], permission: 'unknown' }) }, { bridge: { snapshot: () => ({ connected: false, state: null }), call: async () => ({ ok: false }) }, asr }).map((tool) => [tool.name, tool]))
const offlineValue = await offline.get('listen_record').execute({ seconds: 1 }, {})
const offlineText = offline.get('listen_record').output.render({}, offlineValue).map((part) => part.text).join('')
check('offline render explains the page', /录音失败/.test(offlineText), offlineText)

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length === 0 ? 0 : 1)
