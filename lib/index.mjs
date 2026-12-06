// dsh-listen — host entry.
//
// Registers the capture tools, the loopback HTTP surface the open page polls, the
// WebSocket transcript relay (PCM in, HTTP transcription out), and the speech-to-
// text half the「服务」tab drives. The Host has no microphone of its own: capture
// permission and the device list belong to the browser page, so every recording
// travels to the page through the bridge in `bridge.mjs`. No DSH package is
// imported, so a linked directory install works unchanged.

import { createAsr } from './asr/service.mjs'
import { createBridge } from './bridge.mjs'
import { registerRoutes } from './api.mjs'
import { createRecorder } from './record.mjs'
import { createRelay } from './relay.mjs'
import { createTools } from './tools.mjs'
import { createWsServer, readPrefs } from './ws-server.mjs'

/** Plugin identity, used by the loader for diagnostics. Keep in sync with package.json. */
export const name = 'dsh-listen'

/** `tools` is required; `webServer` is declared so the loopback routes land. */
export const inject = ['tools', 'webServer']

function positive(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function clamp(value, low, high, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(high, Math.max(low, parsed))
}

/** `/x`, `x`, `/x/` and `` all become a usable prefix; empty input returns ''. */
function normalizeApiPath(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  const trimmed = raw.startsWith('/') ? raw.replace(/\/+$/, '') : `/${raw.replace(/\/+$/, '')}`
  return trimmed || '/'
}

/** Fill defaults and coerce the row's config: YAML may hand numbers over as strings. */
function resolveConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const apiPath = normalizeApiPath(input.apiPath) || '/dsh-listen-api'
  return {
    apiPath,
    maxSeconds: clamp(input.maxSeconds, 1, 600, 120),
    defaultGain: clamp(input.defaultGain, 0.1, 8, 1),
    silenceMs: clamp(input.silenceMs, 0, 10_000, 900),
    silenceThreshold: clamp(input.silenceThreshold, -90, 0, -45),
    pollWaitMs: Math.max(1000, positive(input.pollWaitMs, 20_000)),
    resultTimeoutMs: Math.max(1000, positive(input.resultTimeoutMs, 20_000)),
    maxAudioBytes: clamp(input.maxAudioBytes, 65_536, 256 * 1024 * 1024, 32 * 1024 * 1024),
    outputDir: String(input.outputDir ?? '').trim(),
    /** The「服务」tab: the speech-to-text half (listen_config + the /service routes). */
    asr: input.asr !== false,
    // ---- the WebSocket relay: PCM in, HTTP transcription out
    wsPath: String(input.wsPath ?? '').trim() || `${apiPath}/ws`,
    wsHost: String(input.wsHost ?? '').trim() || '127.0.0.1',
    wsPort: Math.round(clamp(input.wsPort, 0, 65_535, 8766)),
    wsAutoStart: input.wsAutoStart !== false,
    wsMaxClients: Math.round(clamp(input.wsMaxClients, 1, 32, 4)),
    maxPcmBytes: clamp(input.maxPcmBytes, 160_000, 256 * 1024 * 1024, 32 * 1024 * 1024),
    pcmIdleMs: clamp(input.pcmIdleMs, 5000, 600_000, 30_000),
  }
}

/**
 * @param ctx plugin context
 * @param config the row's `config` object from cordis.patch.yml
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const bridge = createBridge({
    pollWaitMs: resolved.pollWaitMs,
    resultTimeoutMs: resolved.resultTimeoutMs,
    logger: ctx.logger,
  })
  ctx.effect(() => () => bridge.dispose())

  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  const recorder = createRecorder({ bridge, config: resolved, logger: ctx.logger })
  const asr = resolved.asr ? createAsr({ logger: ctx.logger }) : null

  // The「服务」tab's relay: producers stream s16le PCM in over a WebSocket, the WAV
  // is posted to the configured speech-to-text endpoint, the text goes back.
  const relay = createRelay({ asr, config: resolved, logger: ctx.logger })
  ctx.effect(() => () => relay.stopAll())

  const wsServer = createWsServer({ relay, host: resolved.wsHost, logger: ctx.logger })
  ctx.effect(() => () => wsServer.stop())

  const definitions = createTools(resolved, recorder, { bridge, asr, relay, wsServer })
  ctx.effect(() => {
    const disposers = []
    for (const definition of definitions) {
      try {
        const dispose = ctx.tools.register(definition)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        // A tool left registered by an earlier instance of this module (a live
        // reload) must not cost the rest of the plugin: report it and keep going.
        ctx.logger?.warn?.(`dsh-listen: tool ${definition.name} is already registered: ${error && error.message ? error.message : error}`)
      }
    }
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // A registration the registry already dropped needs no cleanup.
        }
      }
    }
  })

  let routeRegistered = false
  if (webServer && typeof webServer.register === 'function') {
    try {
      ctx.effect(() => registerRoutes(ctx, webServer, bridge, { ...resolved, recorder, asr, relay, wsServer }))
      routeRegistered = true
    } catch (error) {
      // A route clash must not cost the tools: report it and keep going.
      ctx.logger?.warn?.(`dsh-listen: could not register ${resolved.apiPath}: ${error && error.message ? error.message : error}`)
    }
  }

  // The same relay, reachable on the DSH port too: ws://127.0.0.1:<DSH port>/<apiPath>/ws
  let wsRegistered = false
  if (webServer && typeof webServer.registerUpgrade === 'function') {
    try {
      ctx.effect(() => webServer.registerUpgrade({
        path: resolved.wsPath,
        handler: (req, socket) => {
          relay.open(req, socket)
        },
      }))
      wsRegistered = true
    } catch (error) {
      ctx.logger?.warn?.(`dsh-listen: could not register ws ${resolved.wsPath}: ${error && error.message ? error.message : error}`)
    }
  }

  // The standalone listener: the「服务」tab's port, stopped and started from the page.
  if (resolved.wsAutoStart) {
    const prefs = readPrefs()
    const port = Number.isFinite(Number(prefs.port)) ? Number(prefs.port) : resolved.wsPort
    wsServer.start(port).then(
      (status) => ctx.logger?.info?.(`dsh-listen ws listener on ${status.url ?? `${status.host}:${status.port}`}`),
      (error) => ctx.logger?.warn?.(`dsh-listen ws listener: ${error && error.message ? error.message : error}`),
    )
  }

  ctx.logger?.info?.(
    `dsh-listen ready: ${definitions.length} tools (${definitions.map((definition) => definition.name).join(', ')}), `
    + `${routeRegistered ? `http ${resolved.apiPath}` : '没有 webServer：网页端桥不可用，工具会报告未连接'}`
    + `${wsRegistered ? `, ws ${resolved.wsPath}` : ', ws 未注册'}`
    + `${asr ? `, asr (${asr.describe().endpoint.url})` : ', asr 关闭'}`,
  )
}

export default { name, inject, apply }
