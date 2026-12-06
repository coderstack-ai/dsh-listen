// dsh-listen · asr — the「服务」half as one object: settings, transcription, archiving.
//
// The tools and the loopback routes both call this, so a transcript taken from the
// settings panel and one taken by an agent go through exactly the same path.

import fs from 'node:fs'
import path from 'node:path'

import { audioMime } from '../wav.mjs'
import {
  PROVIDERS, configPath, endpointOf, providerOf, readConfig, transcriptDir, writeConfig,
} from './config.mjs'
import { probe, transcribe } from './transcribe.mjs'

/** `***` for a stored secret, '' when there is none: the panel never sees the token. */
function maskedToken(token) {
  return token ? '***' : ''
}

/**
 * @param options `logger`
 */
export function createAsr(options = {}) {
  const logger = options.logger

  /** The settings as the panel sees them: token masked, endpoint resolved. */
  function describe() {
    const config = readConfig()
    const endpoint = endpointOf(config)
    return {
      ...config,
      token: maskedToken(config.token),
      hasToken: Boolean(config.token),
      file: config.file,
      providers: PROVIDERS.map((entry) => ({ ...entry })),
      endpoint,
      outputDir: transcriptDir(config),
    }
  }

  /** Apply a settings patch. A mask sent straight back keeps the stored token. */
  function write(patch) {
    const next = { ...(patch && typeof patch === 'object' ? patch : {}) }
    delete next.version
    if (next.token === '***') delete next.token
    if (typeof next.provider === 'string' && next.provider !== readConfig().provider) {
      // Switching provider drops an endpoint path that belonged to the other one.
      const before = providerOf(readConfig().provider).defaultPath
      if (!next.path || String(next.path) === before) next.path = ''
    }
    const result = writeConfig(next)
    ;(logger?.info ?? (() => {})).call(logger, `dsh-listen: 转写配置写入 ${result.file}`)
    return { ...result, config: { ...result.config, token: maskedToken(result.config.token) }, endpoint: endpointOf(result.config) }
  }

  /** Reachability probe for the panel's「服务可达」card. */
  async function status() {
    const config = readConfig()
    const endpoint = endpointOf(config)
    const reach = await probe(config)
    return {
      ...reach,
      provider: endpoint.provider,
      label: endpoint.label,
      model: endpoint.model,
      auth: endpoint.auth,
      language: config.language || null,
      file: config.file,
      outputDir: transcriptDir(config),
    }
  }

  /** Keep a transcript next to the recordings when `archive` is on. */
  function archive(text, meta = {}) {
    const config = readConfig()
    if (!config.archive) return null
    const dir = transcriptDir(config)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = path.join(dir, `transcript-${stamp}.md`)
    try {
      fs.mkdirSync(dir, { recursive: true })
      const lines = [
        `# ${meta.title ?? '转写'}`,
        '',
        `- 时间：${new Date().toISOString()}`,
        `- 服务：${meta.provider ?? config.provider}${meta.model ? ` (${meta.model})` : ''}`,
        meta.audioPath ? `- 录音：${meta.audioPath}` : null,
        meta.durationMs ? `- 时长：${Math.round(meta.durationMs / 1000 * 10) / 10} 秒` : null,
        '',
        '---',
        '',
        text,
        '',
      ].filter((line) => line !== null)
      fs.writeFileSync(file, lines.join('\n'), 'utf8')
      return file
    } catch (error) {
      ;(logger?.warn ?? (() => {})).call(logger, `dsh-listen: 转写归档失败 ${error && error.message ? error.message : error}`)
      return null
    }
  }

  /** Transcribe one file already on disk (a recording, or an audio file a caller named). */
  async function transcribeFile(file, settings = {}) {
    const absolute = path.resolve(String(file))
    let stat
    try {
      stat = fs.statSync(absolute)
    } catch {
      throw new Error(`找不到音频文件：${absolute}`)
    }
    if (!stat.isFile()) throw new Error(`不是文件：${absolute}`)
    const limit = 128 * 1024 * 1024
    if (stat.size > limit) throw new Error(`文件太大：${(stat.size / 1048576).toFixed(1)} MiB > 上限 ${limit / 1048576} MiB`)
    const buffer = fs.readFileSync(absolute)
    const config = readConfig()
    const result = await transcribe({
      buffer,
      filename: path.basename(absolute),
      mime: audioMime(absolute),
      config,
      language: settings.language,
      prompt: settings.prompt,
      model: settings.model,
      signal: settings.signal,
    })
    const archived = archive(result.text, {
      title: path.basename(absolute),
      provider: result.provider,
      model: result.model,
      audioPath: absolute,
      durationMs: settings.durationMs,
    })
    return { ...result, audioPath: absolute, archived, bytes: buffer.length }
  }

  /** Transcribe audio bytes the page just captured, without a round trip to disk. */
  async function transcribeBuffer(buffer, meta = {}, settings = {}) {
    const config = readConfig()
    const result = await transcribe({
      buffer,
      filename: meta.filename ?? 'clip.wav',
      mime: meta.mime ?? 'audio/wav',
      config,
      language: settings.language,
      prompt: settings.prompt,
      model: settings.model,
      signal: settings.signal,
    })
    const archived = archive(result.text, {
      title: meta.title ?? meta.filename ?? 'clip.wav',
      provider: result.provider,
      model: result.model,
      durationMs: settings.durationMs,
    })
    return { ...result, archived, bytes: buffer.length }
  }

  return { describe, write, status, transcribeFile, transcribeBuffer, archive, file: configPath }
}
