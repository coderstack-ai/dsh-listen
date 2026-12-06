// dsh-listen — the loopback HTTP surface the open page talks to.
//
// One prefix route, dispatched internally: the harness route table is keyed by
// path, so a second registration on the same path would throw. Everything here is
// same-origin, loopback-only and unauthenticated by design: route handlers run
// before the harness session auth, so the guard below is ours.

import { createReadStream, statSync } from 'node:fs'

import { PAGE_HINT } from './record.mjs'

/** Largest request body accepted: a 2-minute 16 kHz mono WAV is ~3.8 MB, base64 ~5 MB. */
const AUDIO_BODY_LIMIT = 64 * 1024 * 1024
const JSON_BODY_LIMIT = 2 * 1024 * 1024

function sendJson(res, status, value) {
  if (res.destroyed || res.writableEnded) return
  const body = `${JSON.stringify(value)}\n`
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function isLoopback(req) {
  const address = (req.socket && (req.socket.remoteAddress
    || (req.socket._socket && req.socket._socket.remoteAddress))) || ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.')
}

async function readJsonBody(req, limit = JSON_BODY_LIMIT) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error(`request body too large (> ${Math.round(limit / 1048576)} MiB)`)
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON body must be an object')
  return parsed
}

/** Answer one file read, honouring a single `Range` so the audio element can seek. */
function streamMedia(req, res, entry) {
  let size = entry.size
  try {
    size = statSync(entry.path).size
  } catch {
    sendJson(res, 404, { error: '录音文件已经不在了' })
    return
  }
  const base = {
    'Content-Type': entry.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  }
  const header = typeof req.headers.range === 'string' ? req.headers.range : ''
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (match[1] === '' && match[2] === '')) {
    res.writeHead(200, { ...base, 'Content-Length': size })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(entry.path)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
    return
  }
  let start
  let end
  if (match[1] === '') {
    const tail = Math.min(Number(match[2]) || 0, size)
    start = size - tail
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    res.writeHead(416, { ...base, 'Content-Range': `bytes */${size}` })
    res.end()
    return
  }
  res.writeHead(206, {
    ...base,
    'Content-Range': `bytes ${start}-${end}/${size}`,
    'Content-Length': end - start + 1,
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(entry.path, { start, end })
  stream.on('error', () => res.destroy())
  stream.pipe(res)
}

/**
 * The WebSocket relay as the page sees it: where captured PCM should go, whether
 * the local listener is running, and what it has received.
 */
function wsBlock(options) {
  const described = options.asr ? options.asr.describe() : null
  const listener = options.wsServer ? options.wsServer.status() : null
  const info = options.relay ? options.relay.info() : { clients: 0, totalBytes: 0, last: null, detail: [] }
  return {
    enabled: described ? described.streamWs !== false : false,
    url: described ? described.wsUrl : '',
    localUrl: listener && listener.url ? listener.url : null,
    sameportPath: options.wsPath ?? `${options.apiPath}/ws`,
    running: Boolean(listener && listener.running),
    port: listener ? listener.port : null,
    requestedPort: listener ? listener.requestedPort : null,
    clients: info.clients,
    bytes: info.totalBytes,
    streams: info.totalStreams,
    last: info.last,
    detail: info.detail,
  }
}

/**
 * Register the loopback API.
 * @param ctx plugin context
 * @param webServer the `webServer` service
 * @param bridge the capture bridge
 * @param options `apiPath`, `recorder`, `asr`, `relay`, `wsServer`
 * @returns the route disposer
 */
export function registerRoutes(ctx, webServer, bridge, options) {
  const { apiPath, recorder, asr, relay, wsServer } = options
  return webServer.register({
    kind: 'prefix',
    path: apiPath,
    handler: async (req, res) => {
      if (!isLoopback(req)) {
        sendJson(res, 403, { error: 'loopback only' })
        return
      }
      let route = ''
      let url
      try {
        url = new URL(req.url ?? '/', 'http://listen.invalid')
        route = url.pathname.slice(apiPath.length) || '/'
      } catch {
        sendJson(res, 400, { error: 'bad url' })
        return
      }
      const method = req.method ?? 'GET'
      const clientId = url.searchParams.get('client') || null
      const bootAt = Number(url.searchParams.get('boot')) || 0

      try {
        // ---------------------------------------------------------- bridge
        if (route === '/health') {
          sendJson(res, 200, { ok: true, ...bridge.snapshot(), ws: wsBlock(options) })
          return
        }

        if (route === '/state' && (method === 'GET' || method === 'HEAD')) {
          sendJson(res, 200, { ok: true, ...bridge.snapshot(), ws: wsBlock(options) })
          return
        }

        if (route === '/next' && method === 'GET') {
          const wait = Number(url.searchParams.get('wait')) || undefined
          const answer = await bridge.poll(wait, clientId, bootAt)
          sendJson(res, 200, { ok: true, ...answer, ...bridge.snapshot(), ws: wsBlock(options) })
          return
        }

        if (route === '/report' && method === 'POST') {
          const body = await readJsonBody(req, AUDIO_BODY_LIMIT)
          const kind = String(body.kind ?? '')
          const pageId = String(body.client ?? clientId ?? '')
          if (kind === 'state') {
            bridge.noteState(body.state, pageId)
            sendJson(res, 200, { ok: true })
            return
          }
          if (kind === 'result') {
            if (body.state && typeof body.state === 'object') bridge.noteState(body.state, pageId)
            const settled = bridge.settle({
              cmdId: body.cmdId,
              ok: body.ok,
              data: body.data,
              error: body.error,
            })
            sendJson(res, 200, settled)
            return
          }
          if (kind === 'event') {
            if (body.state && typeof body.state === 'object') bridge.noteState(body.state, pageId)
            bridge.warn(`页面事件: ${String(body.event ?? '')} ${String(body.detail ?? '')}`.trim())
            sendJson(res, 200, { ok: true })
            return
          }
          sendJson(res, 400, { error: `unknown report kind "${kind}"` })
          return
        }

        // ------------------------------------------------------- recording
        if (route === '/record' && method === 'POST') {
          const body = await readJsonBody(req)
          const result = await recorder.record({
            seconds: body.seconds,
            silenceMs: body.silenceMs,
            threshold: body.threshold,
            gain: body.gain,
            device: body.device,
            transcribe: body.transcribe === true,
          }, { label: 'panel' })
          if (result.path) {
            // Hand the page a URL it can play without knowing the path.
            result.mediaId = bridge.registerMedia(result.path, 'audio/wav', result.bytes, result.name)
          }
          sendJson(res, 200, result)
          return
        }

        if (route === '/stop' && method === 'POST') {
          sendJson(res, 200, await recorder.stop())
          return
        }

        // ---------------------------------------------------- ws relay
        if (route === '/ws' && (method === 'GET' || method === 'HEAD')) {
          sendJson(res, 200, { ok: true, ...wsBlock(options) })
          return
        }

        if (route === '/ws/start' && method === 'POST') {
          if (!wsServer) throw new Error('WebSocket 监听不可用')
          const body = await readJsonBody(req)
          const started = await wsServer.start(Number(body.port))
          sendJson(res, 200, { ok: true, ...started, ...wsBlock(options) })
          return
        }

        if (route === '/ws/stop' && method === 'POST') {
          if (!wsServer) throw new Error('WebSocket 监听不可用')
          const stopped = wsServer.stop()
          sendJson(res, 200, { ok: true, ...stopped, ...wsBlock(options) })
          return
        }

        if (route === '/ws/kick' && method === 'POST') {
          if (!relay) throw new Error('WebSocket 转发不可用')
          const closed = relay.stopAll()
          sendJson(res, 200, { ok: true, kicked: closed.stopped, ...wsBlock(options) })
          return
        }

        // ---------------------------------------------------------- media
        if (route.startsWith('/media/')) {
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(res, 405, { error: 'GET only' })
            return
          }
          const entry = bridge.mediaOf(route.slice('/media/'.length))
          if (!entry) {
            sendJson(res, 404, { error: 'unknown media id' })
            return
          }
          streamMedia(req, res, entry)
          return
        }

        // -------------------------------------------------------- service
        if (asr && (route === '/service' || route.startsWith('/service/'))) {
          const sub = route.slice('/service'.length) || '/'
          if (sub === '/providers' && method === 'GET') {
            sendJson(res, 200, { ok: true, ...asr.describe() })
            return
          }
          if (sub === '/config' && (method === 'GET' || method === 'HEAD')) {
            sendJson(res, 200, { ok: true, ...asr.describe() })
            return
          }
          if (sub === '/config' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
            const body = await readJsonBody(req)
            const fields = body.fields && typeof body.fields === 'object' ? body.fields : body
            const result = asr.write(fields)
            sendJson(res, 200, { ok: true, ...result, config: { ...result.config, ...asr.describe() } })
            return
          }
          if (sub === '/status' && method === 'GET') {
            sendJson(res, 200, { ok: true, ...(await asr.status()), ws: wsBlock(options) })
            return
          }
          if (sub === '/transcribe' && method === 'POST') {
            const body = await readJsonBody(req, AUDIO_BODY_LIMIT)
            const settings = {
              language: body.language,
              prompt: body.prompt,
              model: body.model,
              durationMs: body.durationMs,
            }
            const result = body.path
              ? await asr.transcribeFile(body.path, settings)
              : body.audioBase64
                ? await asr.transcribeBuffer(
                  Buffer.from(String(body.audioBase64), 'base64'),
                  { filename: body.filename ?? 'clip.wav', mime: body.mime ?? 'audio/wav', title: body.title },
                  settings,
                )
                : (() => { throw new Error('transcribe 需要 path 或 audioBase64') })()
            sendJson(res, 200, { ok: true, ...result })
            return
          }
          sendJson(res, 404, { error: `unknown service route ${sub}` })
          return
        }

        sendJson(res, 404, { error: `unknown route ${route}` })
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        bridge.warn(`api ${route}: ${message}`)
        sendJson(res, 500, { ok: false, error: message })
      }
    },
  })
}

export { PAGE_HINT }
