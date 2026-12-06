// dsh-listen — the transcript relay: WebSocket PCM in, HTTP transcription out.
//
// A producer (the page's microphone engine, or any local program) opens a
// WebSocket, sends one JSON `start` describing the PCM, then binary frames of
// signed 16-bit little-endian samples, then one JSON `end`. The relay buffers the
// samples, wraps them in a WAV, posts that to the configured speech-to-text
// endpoint, and sends the text back on the same socket.
//
//   -> {"type":"start","sampleRate":16000,"channels":1,"transcribe":true}
//   <- {"type":"started","id":"…"}
//   -> <binary s16le frames>
//   <- {"type":"ack","bytes":64000,"chunks":20}
//   -> {"type":"end"}
//   <- {"type":"transcript","text":"…","provider":"openai","model":"whisper-1","ms":812}
//   <- {"type":"relayed"}                      (when transcribe was false)

import { randomBytes } from 'node:crypto'

import { pcmToWav } from './wav.mjs'
import { acceptWebSocket } from './ws.mjs'

let counter = 0

function mint() {
  counter += 1
  return `w${counter.toString(36)}${randomBytes(3).toString('hex')}`
}

function stamp(now = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * @param options `asr` (the speech-to-text half, or null), `config`, `logger`
 */
export function createRelay(options) {
  const { asr, logger } = options
  const maxClients = Math.max(1, Number(options.config?.wsMaxClients) || 4)
  const maxPcmBytes = Math.max(160_000, Number(options.config?.maxPcmBytes) || 32 * 1024 * 1024)
  const idleMs = Math.max(5000, Number(options.config?.pcmIdleMs) || 30_000)

  /** @type {Map<string, object>} */
  const clients = new Map()
  let totalBytes = 0
  let totalStreams = 0
  let lastTranscript = null

  function warn(message) {
    try {
      logger?.warn?.(`dsh-listen relay: ${message}`)
    } catch {
      // A throwing logger must not break a stream.
    }
  }

  function info() {
    return {
      clients: clients.size,
      totalBytes,
      totalStreams,
      last: lastTranscript ? { ...lastTranscript } : null,
      detail: [...clients.values()].map((client) => ({
        id: client.id,
        remote: client.remote,
        bytes: client.session?.bytes ?? 0,
        chunks: client.session?.chunks?.length ?? 0,
        sampleRate: client.session?.sampleRate ?? null,
        channels: client.session?.channels ?? null,
        transcribe: client.session?.transcribe === true,
        ms: client.session ? Date.now() - client.session.startedAt : 0,
      })),
    }
  }

  /** Wrap whatever was buffered and answer the producer. */
  async function finalize(client, reason) {
    const session = client.session
    if (!session) return null
    client.session = null
    if (session.timer !== null) clearTimeout(session.timer)
    const bytes = session.bytes
    const durationMs = Math.round((bytes / (2 * session.channels) / session.sampleRate) * 1000)
    if (bytes < 1600) {
      client.conn.sendText(JSON.stringify({ type: 'empty', reason, bytes }))
      return { ok: false, reason: 'too short', bytes }
    }
    totalBytes += bytes
    totalStreams += 1
    const pcm = Buffer.concat(session.chunks, bytes)
    const result = { bytes, durationMs, sampleRate: session.sampleRate, channels: session.channels, reason }
    if (session.transcribe !== true || asr === null) {
      client.conn.sendText(JSON.stringify({ type: 'relayed', ...result }))
      return { ok: true, transcribed: false, ...result }
    }
    try {
      const wav = pcmToWav(pcm, session.sampleRate, session.channels)
      const heard = await asr.transcribeBuffer(wav, { filename: `relay-${stamp()}.wav`, mime: 'audio/wav', title: 'relay' }, {
        language: session.language,
        prompt: session.prompt,
        model: session.model,
        durationMs,
      })
      lastTranscript = {
        text: heard.text,
        provider: heard.provider,
        model: heard.model,
        ms: heard.ms,
        bytes,
        durationMs,
        at: new Date().toISOString(),
        remote: client.remote,
      }
      client.conn.sendText(JSON.stringify({
        type: 'transcript',
        text: heard.text,
        provider: heard.provider,
        model: heard.model,
        serviceMs: heard.ms,
        bytes,
        durationMs,
      }))
      return { ok: true, transcribed: true, ...result, text: heard.text }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      warn(`transcribe failed: ${message}`)
      client.conn.sendText(JSON.stringify({ type: 'error', error: message, bytes, durationMs }))
      return { ok: false, ...result, error: message }
    }
  }

  /** Start (or restart) one client's session. */
  function beginSession(client, payload) {
    const sampleRate = Math.min(192_000, Math.max(8000, Math.round(Number(payload.sampleRate) || 16_000)))
    const channels = Number(payload.channels) === 2 ? 2 : 1
    if (client.session && client.session.bytes > 0) void finalize(client, 'restart')
    client.session = {
      chunks: [],
      bytes: 0,
      sampleRate,
      channels,
      language: typeof payload.language === 'string' ? payload.language : '',
      prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
      model: typeof payload.model === 'string' ? payload.model : '',
      transcribe: payload.transcribe === true,
      startedAt: Date.now(),
      ackAt: 0,
      timer: null,
    }
    client.session.timer = setTimeout(() => {
      // A producer that stops talking without saying `end` should not hold memory.
      if (client.session) {
        void finalize(client, 'idle')
        client.conn.close(1000, 'idle')
      }
    }, idleMs)
    client.session.timer.unref?.()
    client.conn.sendText(JSON.stringify({ type: 'started', id: client.id, sampleRate, channels }))
  }

  /** Accept one upgraded socket and run its stream. */
  function open(req, socket) {
    if (clients.size >= maxClients) {
      warn(`refused a producer: ${maxClients} already connected`)
      socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n')
      return null
    }
    const id = mint()
    const client = { id, conn: null, remote: '', session: null, refused: false }
    const conn = acceptWebSocket(req, socket, {
      maxFrameBytes: 1024 * 1024,
      onText: (text) => {
        let payload
        try {
          payload = JSON.parse(text)
        } catch {
          conn.sendText(JSON.stringify({ type: 'error', error: 'text frames must be JSON' }))
          return
        }
        const type = String(payload?.type ?? '')
        if (type === 'start') {
          beginSession(client, payload)
          return
        }
        if (type === 'end') {
          void finalize(client, 'end')
          return
        }
        if (type === 'abort') {
          // The producer decided the audio is not worth transcribing (silence).
          const dropped = client.session
          client.session = null
          if (dropped && dropped.timer) clearTimeout(dropped.timer)
          conn.sendText(JSON.stringify({ type: 'aborted', bytes: dropped ? dropped.bytes : 0 }))
          return
        }
        if (type === 'status') {
          conn.sendText(JSON.stringify({ type: 'status', ...info() }))
          return
        }
        if (type === 'ping') {
          conn.sendText(JSON.stringify({ type: 'pong', at: Date.now() }))
          return
        }
        conn.sendText(JSON.stringify({ type: 'error', error: `unknown type "${type}"` }))
      },
      onBinary: (chunk) => {
        if (!client.session) beginSession(client, {})
        const session = client.session
        if (!session) return
        if (session.bytes + chunk.length > maxPcmBytes) {
          void finalize(client, 'overflow')
          conn.sendText(JSON.stringify({ type: 'error', error: `stream exceeds ${maxPcmBytes} bytes` }))
          conn.close(1009, 'too large')
          return
        }
        session.chunks.push(Buffer.from(chunk))
        session.bytes += chunk.length
        const now = Date.now()
        if (now - session.ackAt > 1000) {
          session.ackAt = now
          conn.sendText(JSON.stringify({ type: 'ack', bytes: session.bytes, chunks: session.chunks.length }))
        }
      },
      onClose: () => {
        if (client.session) void finalize(client, 'close')
        clients.delete(id)
      },
      onEnd: () => {
        // The producer half-closed: finish whatever it left, then close our side so
        // the socket is actually released instead of dangling half-open.
        void Promise.resolve(client.session ? finalize(client, 'end') : null).finally(() => {
          try {
            conn.close(1000, 'done')
          } catch {
            // A socket that is already gone needs no close.
          }
        })
      },
    })
    if (!conn) return null
    client.conn = conn
    client.remote = conn.remoteAddress || 'unknown'
    clients.set(id, client)
    conn.sendText(JSON.stringify({ type: 'ready', id, idleMs }))
    return client
  }

  /** Drop every producer and their buffered audio. */
  function stopAll() {
    let stopped = 0
    for (const client of clients.values()) {
      try {
        client.conn.close(1001, 'server stopping')
        stopped += 1
      } catch {
        // A socket that is already gone needs no close.
      }
    }
    clients.clear()
    return { stopped }
  }

  return { open, stopAll, info, size: () => clients.size, get last() { return lastTranscript } }
}
