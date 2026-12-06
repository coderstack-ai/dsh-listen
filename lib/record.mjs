// dsh-listen — recording, once, for both the tools and the loopback route.
//
// A recording is one bridge command: the page owns the microphone, captures for a
// while, resamples to 16 kHz mono and answers with WAV bytes in base64. Here those
// bytes become a file with a name a person can find again, and the facts a model
// can act on (duration, level, whether it was silence).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { wavInfo } from './wav.mjs'

/** Where recordings land when the row's config names no directory. */
export function stateHome() {
  const override = process.env.DSH_LISTEN_HOME
  if (override && override.trim()) return path.resolve(override.trim())
  return path.join(os.homedir(), '.dsh', 'dsh-listen')
}

export function audioDir(config) {
  const dir = config && config.outputDir ? String(config.outputDir).trim() : ''
  return dir ? path.resolve(dir) : path.join(stateHome(), 'audio')
}

/** `20261206-104512-318`: sortable, unique enough per recording. */
function stamp(now = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    + `-${pad(now.getMilliseconds(), 3)}`
}

function clamp(value, low, high, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(high, Math.max(low, parsed))
}

/**
 * @param options `bridge`, `config` (the resolved row config), `logger`
 */
export function createRecorder(options) {
  const { bridge, config, logger } = options
  const maxSeconds = Math.max(1, Number(config.maxSeconds) || 120)
  const maxBytes = Math.max(1, Number(config.maxAudioBytes) || 32 * 1024 * 1024)

  /** The arguments one recording call actually uses, with every bound applied. */
  function plan(input = {}) {
    const seconds = clamp(input.seconds, 0.3, maxSeconds, 5)
    const silenceMs = clamp(input.silenceMs, 0, 10_000, config.silenceMs)
    const threshold = clamp(input.threshold, -90, 0, config.silenceThreshold)
    const gain = clamp(input.gain, 0.1, 8, config.defaultGain)
    return {
      seconds,
      silenceMs,
      threshold,
      gain: Math.round(gain * 100) / 100,
      device: input.device === undefined || input.device === null ? undefined : String(input.device),
      sampleRate: 16_000,
      channels: 1,
      /** Ask the page to wait for the relay's transcript before answering. */
      transcribe: input.transcribe === true,
    }
  }

  /** The wait budget for one planned recording: capture time plus a fixed margin. */
  function budgetFor(planned, extraMs = 0) {
    // The page also waits for the relay's transcript when one was requested, and
    // that wait includes the HTTP transcription round trip.
    const tail = planned.transcribe === true ? 25_000 : 12_000
    return Math.round(planned.seconds * 1000) + tail + extraMs
  }

  /**
   * Capture once and write the WAV. Resolves with everything a caller reports.
   * @param input seconds, silenceMs, threshold, gain, device
   * @param settings `signal`, `save` (default true), `label`
   */
  async function record(input = {}, settings = {}) {
    const planned = plan(input)
    const snapshot = bridge.snapshot()
    if (!snapshot.connected) {
      return {
        ok: false,
        error: '网页端没有连上：录音发生在打开的 DSH 页面里，请先打开（或刷新）那个页面。',
        planned,
        ...pageFacts(snapshot),
      }
    }
    const answer = await bridge.call('record', planned, {
      signal: settings.signal,
      timeoutMs: budgetFor(planned),
    })
    if (answer.ok === false) {
      return { ok: false, error: answer.error ?? '页面没有完成录音', planned, ...pageFacts(bridge.snapshot()) }
    }
    const base64 = String(answer.audioBase64 ?? '')
    if (!base64) {
      return { ok: false, error: '页面返回了空录音', planned, ...pageFacts(bridge.snapshot()) }
    }
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.length > maxBytes) {
      return {
        ok: false,
        error: `录音太大：${(bytes.length / 1048576).toFixed(1)} MiB > 上限 ${(maxBytes / 1048576).toFixed(0)} MiB，请缩短录音。`,
        planned,
        ...pageFacts(bridge.snapshot()),
      }
    }
    const info = wavInfo(bytes)
    const facts = {
      ok: true,
      bytes: bytes.length,
      sampleRate: info?.sampleRate ?? planned.sampleRate,
      channels: info?.channels ?? planned.channels,
      durationMs: answer.durationMs ?? info?.durationMs ?? null,
      rmsDbfs: answer.rmsDbfs ?? null,
      peakDbfs: answer.peakDbfs ?? null,
      silent: answer.silent === true,
      reason: answer.reason ?? null,
      device: answer.deviceLabel ?? planned.device ?? null,
      sourceSampleRate: answer.sourceSampleRate ?? null,
      /** What the WebSocket relay heard, when the page waited for it. */
      streamTranscript: answer.streamTranscript ?? null,
      stream: answer.stream ?? null,
      planned,
      ...pageFacts(bridge.snapshot()),
    }
    if (settings.save === false) {
      return { ...facts, audioBase64: base64, wavInfo: info }
    }
    const dir = audioDir(config)
    const file = path.join(dir, `${settings.label ?? 'listen'}-${stamp()}.wav`)
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, bytes)
    } catch (error) {
      return { ...facts, ok: false, error: `录音写不进 ${file}：${error && error.message ? error.message : error}` }
    }
    ;(logger?.info ?? (() => {})).call(logger, `dsh-listen: 录音 ${file} (${facts.durationMs ?? '?'} ms)`)
    return { ...facts, path: file, name: path.basename(file), wavInfo: info }
  }

  /** Stop a recording already in progress; resolves when the page has stopped. */
  async function stop(settings = {}) {
    const answer = await bridge.call('stop', {}, { signal: settings.signal, timeoutMs: 15_000 })
    return { ok: answer.ok !== false, stopped: answer.stopped === true, error: answer.error, ...pageFacts(bridge.snapshot()) }
  }

  return { record, stop, plan, budgetFor, audioDir: () => audioDir(config), maxSeconds }
}

/** The capture facts a tool or route reports back, flattened for the model. */
export function pageFacts(snapshot) {
  const state = snapshot.state ?? {}
  return {
    connected: snapshot.connected,
    devices: Array.isArray(state.devices) ? state.devices : [],
    selected: state.selected ?? null,
    selectedLabel: state.selectedLabel ?? null,
    permission: state.permission ?? 'unknown',
    level: state.level ?? null,
    capturing: state.capturing ?? null,
    last: state.last ?? null,
    hint: snapshot.connected ? undefined : PAGE_HINT,
  }
}

export const PAGE_HINT = '网页端没有连上，所以录不到声音。请在被 DSH 打开的网页界面里停留一下（或刷新该页面），'
  + '再重试；页面只需存在一次，之后一直保持连接。'
