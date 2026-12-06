// dsh-listen · asr — the speech-to-text call itself.
//
// Two request shapes ship today, both plain HTTP with a multipart WAV body:
//   openai     POST <baseUrl><path>   → JSON {"text": "..."} (or plain text)
//   whispercpp POST <baseUrl><path>   → JSON {"text": "..."}
// Anything else is a configuration problem, reported rather than guessed at.

import { endpointOf, providerOf } from './config.mjs'

/** First N characters of a body, so an error names what the server actually said. */
function snippet(value, limit = 240) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** Pull the transcript out of whatever shape the endpoint answered. */
function textOf(body, contentType) {
  const raw = String(body ?? '').trim()
  if (!raw) return ''
  const looksJson = /json/i.test(contentType) || raw.startsWith('{') || raw.startsWith('[')
  if (!looksJson) return raw
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (typeof parsed === 'string') return parsed.trim()
  if (!parsed || typeof parsed !== 'object') return raw
  for (const key of ['text', 'result', 'transcription', 'transcript', 'content']) {
    if (typeof parsed[key] === 'string' && parsed[key].trim()) return parsed[key].trim()
  }
  if (Array.isArray(parsed.segments)) {
    const joined = parsed.segments
      .map((segment) => (segment && typeof segment.text === 'string' ? segment.text.trim() : ''))
      .filter(Boolean)
      .join(' ')
    if (joined) return joined
  }
  return ''
}

/** `signal` that fires on the caller's abort or the configured timeout, whichever is first. */
function deadline(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 60_000))
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  return timeout
}

/**
 * Transcribe one audio buffer.
 * @param options `buffer`, `filename`, `mime`, `config`, plus optional
 *   `language`, `prompt`, `model`, `signal`
 * @returns `{ text, provider, model, endpoint, ms }`
 */
export async function transcribe(options) {
  const { buffer, filename = 'audio.wav', mime = 'audio/wav', config, signal } = options
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('没有可转写的音频数据')
  const provider = providerOf(config.provider)
  if (provider.id === 'none') {
    throw new Error('转写服务已关闭：在「服务」标签里选一个语音识别服务，或运行 listen_config { action: "set", fields: { provider: "openai" } }')
  }
  const endpoint = endpointOf(config)
  const model = String(options.model ?? '').trim() || endpoint.model
  const language = String(options.language ?? config.language ?? '').trim()
  const prompt = String(options.prompt ?? config.prompt ?? '').trim()

  const form = new FormData()
  form.append('file', new Blob([buffer], { type: mime }), filename)
  if (provider.id === 'openai') {
    if (model) form.append('model', model)
    const format = String(config.responseFormat ?? 'json')
    form.append('response_format', format === 'text' ? 'text' : format)
    if (language) form.append('language', language)
    if (prompt) form.append('prompt', prompt)
    form.append('temperature', '0')
  } else {
    form.append('response_format', 'json')
    form.append('temperature', '0')
    if (language) form.append('language', language)
    if (prompt) form.append('prompt', prompt)
  }

  const headers = {}
  if (config.token) headers.Authorization = `Bearer ${config.token}`

  const startedAt = Date.now()
  let response
  try {
    response = await fetch(endpoint.url, {
      method: 'POST',
      headers,
      body: form,
      signal: deadline(signal, config.timeoutMs),
    })
  } catch (error) {
    const name = error && error.name ? error.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new Error(`转写超时（${Math.round((config.timeoutMs || 60_000) / 1000)} 秒）：${endpoint.url}`)
    }
    throw new Error(`连不上转写服务 ${endpoint.url}：${error && error.message ? error.message : error}`)
  }
  const contentType = response.headers.get('content-type') ?? ''
  const body = await response.text()
  if (!response.ok) {
    throw new Error(`转写服务返回 HTTP ${response.status}：${snippet(body) || '(空响应)'}`)
  }
  const ms = Date.now() - startedAt
  const text = textOf(body, contentType)
  if (!text) {
    throw new Error(`转写服务没有给回文字（HTTP ${response.status}，${snippet(body) || '空响应'}）`)
  }
  return { text, provider: provider.id, model: model || null, endpoint: endpoint.url, language: language || null, ms }
}

/**
 * Is the configured service answering at all? Any HTTP status counts as reachable:
 * a 404 on the root still proves something is listening on that origin.
 */
export async function probe(config) {
  const endpoint = endpointOf(config)
  if (providerOf(config.provider).id === 'none') {
    return { reachable: false, disabled: true, endpoint: endpoint.url, error: '转写服务已关闭' }
  }
  const startedAt = Date.now()
  try {
    const response = await fetch(endpoint.baseUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(4000),
    })
    return {
      reachable: true,
      status: response.status,
      endpoint: endpoint.url,
      baseUrl: endpoint.baseUrl,
      ms: Date.now() - startedAt,
    }
  } catch (error) {
    return {
      reachable: false,
      endpoint: endpoint.url,
      baseUrl: endpoint.baseUrl,
      ms: Date.now() - startedAt,
      error: error && error.message ? error.message : String(error),
    }
  }
}
