// dsh-listen · asr — host-side settings store for the「服务」tab.
//
// One source of truth on disk, shared by the agent (through listen_config) and by
// the settings panel. Nothing is cached in memory, so a write from either side is
// visible on the very next read.
//
// Location: <home>/.dsh/dsh-listen/config.json
// Overrides: DSH_LISTEN_HOME (directory) or DSH_LISTEN_CFG (exact file).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Every field the speech-to-text half understands, with its out-of-the-box value. */
export const DEFAULTS = Object.freeze({
  version: 1,
  /** Which speech-to-text service answers the panel: openai | whispercpp | none. */
  provider: 'openai',
  /** Service origin, no trailing slash. Both shipped providers are HTTP JSON APIs. */
  baseUrl: 'http://127.0.0.1:8080',
  /** Endpoint path under baseUrl. Empty means the provider's default. */
  path: '',
  /** Optional bearer token; a hosted endpoint or a proxy in front of a local one may need one. */
  token: '',
  /** Model id. Empty means the provider's default ("whisper-1", or none for whisper.cpp). */
  model: '',
  /** Spoken language hint: "zh", "en", … Empty lets the service detect it. */
  language: '',
  /** Decoding hint: names, jargon and punctuation the recognizer should expect. */
  prompt: '',
  /** Response shape asked from an OpenAI-compatible endpoint: json | text | verbose_json. */
  responseFormat: 'json',
  /** Request timeout in milliseconds. */
  timeoutMs: 60000,
  /** Where transcripts are archived. Empty means <state>/transcripts. */
  outputDir: '',
  /** Write every transcript to a text file next to the recordings. */
  archive: false,
  /**
   * WebSocket the captured PCM is streamed to while recording — the address shown
   * in the「输入设备」tab. Point it at this plugin's own listener (the「服务」tab's
   * port) to have the relay do the transcription, or at any streaming ASR service.
   */
  wsUrl: 'ws://127.0.0.1:8766/',
  /** Stream capture to `wsUrl` at all. */
  streamWs: true,
})

/** Fields a caller may write. Anything else is ignored rather than stored. */
export const WRITABLE = Object.freeze([
  'provider', 'baseUrl', 'path', 'token', 'model', 'language', 'prompt',
  'responseFormat', 'timeoutMs', 'outputDir', 'archive', 'wsUrl', 'streamWs',
])

/** Provider ids the panel offers, with the endpoint each one defaults to. */
export const PROVIDERS = Object.freeze([
  {
    id: 'openai',
    label: 'OpenAI 兼容（/v1/audio/transcriptions）',
    description: 'faster-whisper-server、whisper.cpp 的 OpenAI 兼容模式、SiliconFlow、OpenAI 等；multipart 上传 WAV，回 JSON 的 text。',
    defaultPath: '/v1/audio/transcriptions',
    defaultModel: 'whisper-1',
  },
  {
    id: 'whispercpp',
    label: 'whisper.cpp 服务（/inference）',
    description: 'whisper.cpp 自带的 server 示例；POST /inference 上传 WAV，回 {"text": "..."}。',
    defaultPath: '/inference',
    defaultModel: '',
  },
  {
    id: 'none',
    label: '关闭转写',
    description: '只录音，不调用任何识别服务。listen_record 仍可用，listen_hear 会报告服务未启用。',
    defaultPath: '',
    defaultModel: '',
  },
])

/** The provider entry for one id, falling back to the first shipped provider. */
export function providerOf(id) {
  const key = String(id ?? '').trim().toLowerCase()
  return PROVIDERS.find((entry) => entry.id === key) ?? PROVIDERS[0]
}

/** State directory for the speech-to-text half of this plugin. */
export function stateHome() {
  const override = process.env.DSH_LISTEN_HOME
  if (override && override.trim()) return path.resolve(override.trim())
  return path.join(os.homedir(), '.dsh', 'dsh-listen')
}

/** Absolute path of the settings file actually in use. */
export function configPath() {
  const override = process.env.DSH_LISTEN_CFG
  if (override && override.trim()) return path.resolve(override.trim())
  return path.join(stateHome(), 'config.json')
}

/** Absolute directory transcripts are archived in. */
export function transcriptDir(config) {
  const dir = config && config.outputDir ? String(config.outputDir) : ''
  return dir.trim() ? path.resolve(dir.trim()) : path.join(stateHome(), 'transcripts')
}

/** Coerce one field to its declared type; throws on input we would silently mangle. */
function coerce(key, value) {
  switch (key) {
    case 'baseUrl': {
      const raw = String(value ?? '').trim()
      if (!raw) throw new Error('baseUrl 不能为空')
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
      const url = new URL(withScheme)
      if (!/^https?:$/.test(url.protocol)) throw new Error(`baseUrl 必须是 http(s)，收到 ${url.protocol}`)
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
    }
    case 'path': {
      const raw = String(value ?? '').trim()
      if (!raw) return ''
      if (!raw.startsWith('/')) throw new Error(`path 必须以 / 开头，收到 ${JSON.stringify(value)}`)
      return raw
    }
    case 'provider': {
      const id = String(value ?? '').trim().toLowerCase()
      if (!PROVIDERS.some((entry) => entry.id === id)) {
        throw new Error(`provider 必须是 ${PROVIDERS.map((entry) => entry.id).join(' / ')}，收到 ${JSON.stringify(value)}`)
      }
      return id
    }
    case 'token':
    case 'model':
    case 'language':
    case 'prompt':
    case 'outputDir':
      return value == null ? '' : String(value)
    case 'responseFormat': {
      const id = String(value ?? '').trim().toLowerCase()
      if (!['json', 'text', 'verbose_json'].includes(id)) {
        throw new Error(`responseFormat 必须是 json / text / verbose_json，收到 ${JSON.stringify(value)}`)
      }
      return id
    }
    case 'timeoutMs': {
      const n = Number(value)
      if (!Number.isFinite(n) || n < 1000 || n > 900_000) {
        throw new Error(`timeoutMs 必须是 1000..900000 的毫秒数，收到 ${JSON.stringify(value)}`)
      }
      return Math.round(n)
    }
    case 'archive':
      // Also accepts "on"/"off" from a YAML row or a hand-edited file.
      return value === true || value === 'true' || value === 1 || value === '1' || value === 'on'
    case 'wsUrl': {
      const raw = String(value ?? '').trim()
      if (!raw) return ''
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `ws://${raw}`
      const url = new URL(withScheme)
      if (!/^wss?:$/.test(url.protocol)) throw new Error(`wsUrl 必须是 ws:// 或 wss://，收到 ${url.protocol}`)
      return url.toString()
    }
    case 'streamWs':
      return value === true || value === 'true' || value === 1 || value === '1'
    default:
      return value
  }
}

/** Merge a persisted object over the defaults, coercing each known key. */
function normalize(raw) {
  const out = { ...DEFAULTS }
  if (!raw || typeof raw !== 'object') return out
  for (const key of Object.keys(DEFAULTS)) {
    if (key === 'version') continue
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    try {
      out[key] = coerce(key, raw[key])
    } catch {
      // A hand-edited file with one bad value must not take the whole plugin
      // down: keep the default for that field and let the caller see why.
      out[`${key}Invalid`] = raw[key]
    }
  }
  out.version = DEFAULTS.version
  return out
}

/** Read the settings file, falling back to defaults. */
export function readConfig() {
  const file = configPath()
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { ...normalize(raw), file, exists: true }
  } catch (error) {
    const missing = error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    return {
      ...normalize(null),
      file,
      exists: false,
      ...(missing ? {} : { readError: String(error && error.message ? error.message : error) }),
    }
  }
}

/**
 * Write settings: read the file as it is on disk, overwrite only the keys the
 * caller names, and replace the file atomically. Reading first means a field
 * somebody else added by hand is never dropped by our write.
 */
export function writeConfig(patch) {
  if (!patch || typeof patch !== 'object') throw new Error('writeConfig 需要一个字段对象')
  const file = configPath()
  let disk = {}
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) disk = parsed
  } catch {
    disk = {}
  }
  const applied = {}
  const ignored = []
  for (const [key, value] of Object.entries(patch)) {
    if (!WRITABLE.includes(key)) {
      ignored.push(key)
      continue
    }
    if (value === undefined) continue
    if (value === null || value === '') {
      // "clear this field" means: fall back to the default, not store "".
      applied[key] = DEFAULTS[key]
      continue
    }
    applied[key] = coerce(key, value)
  }
  const next = { ...disk, ...applied, version: DEFAULTS.version }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
  return { applied, ignored, config: normalize(next), file }
}

/** Resolve the endpoint a call will actually use, with provider defaults applied. */
export function endpointOf(config) {
  const provider = providerOf(config.provider)
  const path = String(config.path ?? '').trim() || provider.defaultPath
  return {
    provider: provider.id,
    label: provider.label,
    baseUrl: config.baseUrl,
    path,
    url: path ? `${config.baseUrl}${path}` : config.baseUrl,
    model: String(config.model ?? '').trim() || provider.defaultModel,
    auth: config.token ? 'bearer' : 'none',
  }
}
