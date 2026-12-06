// dsh-listen — client half: the microphone engine and the settings section.
//
// Hand-written in the harness module-loader format: `require` answers the frozen
// platform table (react), everything else is inlined. Two loader rules:
//   1. `id` MUST equal the npm package name, or the host reports
//      `loaded without registering "<pkg>"`.
//   2. Only `exports.inject` / `exports.apply` matter to the harness.
//
// The microphone only exists in the browser page: permission, `getUserMedia` and
// the device list all live here. So this half owns capture — it polls the host's
// loopback API for commands, records, resamples to 16 kHz mono WAV, and reports
// the level and the state back. The settings section is one view onto the same
// engine the agent drives.

window.__ModuleLoader__.load({
  id: 'dsh-listen',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const API = '/dsh-listen-api'
    const CLIENT = `p${Math.random().toString(36).slice(2, 10)}`
    /** This module instance loaded at: the newest instance owns the command queue. */
    const BOOT = Date.now()
    const LS_DEVICE = 'dsh-listen.device'
    const LS_GAIN = 'dsh-listen.gain'
    const LS_PREFS = 'dsh-listen.prefs'
    const DEFAULT_PREFS = { gain: 1, silenceMs: 900, threshold: -45, seconds: 4, language: '' }

    // ------------------------------------------------------------ helpers

    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    function messageOf(error) {
      return String((error && error.message) || error || '未知错误')
    }

    function readLocal(key, fallback) {
      try {
        const value = window.localStorage.getItem(key)
        return value === null ? fallback : value
      } catch {
        return fallback
      }
    }

    function writeLocal(key, value) {
      try {
        window.localStorage.setItem(key, String(value))
      } catch {
        // A blocked storage partition only costs the remembered choice.
      }
    }

    function readPrefs() {
      try {
        const parsed = JSON.parse(readLocal(LS_PREFS, '{}'))
        return { ...DEFAULT_PREFS, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
      } catch {
        return { ...DEFAULT_PREFS }
      }
    }

    function writePrefs(patch) {
      const next = { ...readPrefs(), ...patch }
      writeLocal(LS_PREFS, JSON.stringify(next))
      return next
    }

    function clamp(value, low, high) {
      return Math.min(high, Math.max(low, value))
    }

    function ascii(view, offset, text) {
      for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
    }

    /** Wrap interleaved s16 samples in a 44-byte WAV header. */
    function wavBytes(samples, sampleRate, channels) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      ascii(view, 0, 'RIFF')
      view.setUint32(4, 36 + samples.length * 2, true)
      ascii(view, 8, 'WAVE')
      ascii(view, 12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, channels, true)
      view.setUint32(24, sampleRate, true)
      view.setUint32(28, sampleRate * channels * 2, true)
      view.setUint16(32, channels * 2, true)
      view.setUint16(34, 16, true)
      ascii(view, 36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i += 1) view.setInt16(44 + i * 2, samples[i], true)
      return bytes
    }

    /**
     * Resample mono float audio to the target rate. Downsampling averages the
     * source window (a crude but honest anti-alias filter); upsampling interpolates.
     */
    function resample(input, from, to) {
      if (!(from > 0) || from === to || input.length === 0) return input
      const ratio = from / to
      const frames = Math.max(1, Math.round(input.length / ratio))
      const out = new Float32Array(frames)
      if (ratio > 1) {
        for (let i = 0; i < frames; i += 1) {
          const start = Math.floor(i * ratio)
          const end = Math.min(input.length, Math.floor((i + 1) * ratio))
          let sum = 0
          let count = 0
          for (let j = start; j < end; j += 1) {
            sum += input[j]
            count += 1
          }
          out[i] = count > 0 ? sum / count : 0
        }
        return out
      }
      for (let i = 0; i < frames; i += 1) {
        const position = i * ratio
        const left = Math.floor(position)
        const right = Math.min(input.length - 1, left + 1)
        const fraction = position - left
        out[i] = input[left] * (1 - fraction) + input[right] * fraction
      }
      return out
    }

    /** Base64 of a byte array, in slices small enough for `fromCharCode`. */
    function base64Of(bytes) {
      let binary = ''
      const step = 0x8000
      for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + step, bytes.length)))
      }
      return window.btoa(binary)
    }

    function bytesOfBase64(base64) {
      const binary = window.atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      return bytes
    }

    function dbfsOf(value) {
      return value <= 0 ? -100 : Math.max(-100, 20 * Math.log10(value))
    }

    /**
     * Stateful decimator for live streaming: source blocks go in, 16 kHz samples
     * come out, with the same box-average filter the offline path uses. Keeping
     * the phase across blocks is what makes the streamed audio continuous.
     */
    function createStreamer(sourceRate, targetRate) {
      const ratio = sourceRate / targetRate
      let buf = new Float32Array(0)
      let origin = 0
      let received = 0
      let emitted = 0
      return function push(block) {
        const merged = new Float32Array(buf.length + block.length)
        merged.set(buf)
        merged.set(block, buf.length)
        buf = merged
        received += block.length
        const out = []
        while (Math.round((emitted + 1) * ratio) <= received) {
          const from = Math.round(emitted * ratio)
          const to = Math.round((emitted + 1) * ratio)
          let sum = 0
          let count = 0
          for (let i = from; i < to; i += 1) {
            sum += buf[i - origin]
            count += 1
          }
          out.push(count > 0 ? sum / count : 0)
          emitted += 1
        }
        const consumed = Math.round(emitted * ratio)
        if (consumed - origin > 8192) {
          buf = buf.slice(consumed - origin)
          origin = consumed
        }
        return out
      }
    }

    /** Floats to little-endian s16 bytes, applying the capture gain once. */
    function pcmBytesOf(floats, gain) {
      const bytes = new Uint8Array(floats.length * 2)
      const view = new DataView(bytes.buffer)
      for (let i = 0; i < floats.length; i += 1) {
        const value = clamp(floats[i] * gain, -1, 1)
        view.setInt16(i * 2, Math.round(value < 0 ? value * 32768 : value * 32767), true)
      }
      return bytes
    }

    // ------------------------------------------------------------ engine

    /** The one capture engine this page owns; the agent and the settings view share it. */
    function createEngine() {
      const listeners = new Set()
      const prefs = readPrefs()
      const state = {
        devices: [],
        selected: readLocal(LS_DEVICE, 'default'),
        selectedLabel: '',
        permission: 'unknown',
        gain: clamp(Number(readLocal(LS_GAIN, String(prefs.gain))) || prefs.gain, 0.1, 8),
        level: { dbfs: null, peakDbfs: null, rms: 0, peak: 0, silent: null, at: 0 },
        capturing: { active: false, mode: '', startedAt: 0, ms: 0 },
        last: null,
        sourceRate: null,
        error: '',
        /** Where captured PCM goes, and what the relay last said back. */
        stream: {
          enabled: false,
          url: '',
          local: false,
          connected: false,
          bytes: 0,
          text: '',
          error: '',
          at: 0,
        },
      }

      let context = null
      let stream = null
      /** The deviceId the open stream belongs to; a different pick reopens it. */
      let streamDevice = null
      let source = null
      let analyser = null
      let processor = null
      let sink = null
      let meterBuf = null
      let meterTimer = null
      /** The capture in flight: `{ plan, mode, chunks, frames, silenceMs, startedAt, timer, resolve }`. */
      let session = null
      /** The WebSocket the current capture streams PCM to, when one is configured. */
      let wsConn = null

      function snapshot() {
        return {
          devices: state.devices.map((device) => ({ ...device })),
          selected: state.selected,
          selectedLabel: state.selectedLabel,
          permission: state.permission,
          gain: state.gain,
          level: state.level ? { ...state.level } : null,
          capturing: state.capturing.active
            ? { ...state.capturing, ms: Date.now() - state.capturing.startedAt }
            : { active: false, mode: '', startedAt: 0, ms: 0 },
          last: state.last ? { ...state.last } : null,
          sourceRate: state.sourceRate,
          error: state.error,
          stream: { ...state.stream },
        }
      }

      function emit() {
        const snap = snapshot()
        for (const listener of [...listeners]) {
          try {
            listener(snap)
          } catch {
            // One broken subscriber must not stop the others.
          }
        }
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }

      function labelFor(device, index) {
        if (!device) return '系统默认输入'
        if (device.deviceId === 'default' && !device.label) return '系统默认输入'
        if (device.label) return device.label
        return `输入设备 ${index + 1}`
      }

      /** Ask the browser what it can capture from. Cheap, and needs no permission. */
      async function refreshDevices() {
        const media = navigator.mediaDevices
        if (!media || typeof media.enumerateDevices !== 'function') {
          state.permission = 'unsupported'
          state.error = '这个页面没有麦克风接口（navigator.mediaDevices 缺失）'
          emit()
          return { devices: state.devices, permission: state.permission }
        }
        let list = []
        try {
          list = await media.enumerateDevices()
        } catch (error) {
          state.error = `读取输入设备失败：${messageOf(error)}`
          emit()
          return { devices: state.devices, permission: state.permission, error: state.error }
        }
        const inputs = list.filter((entry) => entry.kind === 'audioinput')
        state.devices = inputs.map((entry, index) => ({
          deviceId: entry.deviceId || `mic-${index}`,
          label: entry.label || '',
          groupId: entry.groupId || '',
          virtual: /virtual|stereo mix|wave out|混音|vb-audio|cable/i.test(entry.label || ''),
        }))
        if (state.devices.length === 0) {
          // No capture endpoint exists: keep one selectable entry so "default" still
          // means something, but say so instead of inventing a microphone.
          state.devices = [{ deviceId: 'default', label: '系统默认输入', groupId: '', virtual: false, placeholder: true }]
        }
        // Permission state: labels only exist once somebody granted the mic.
        const labelled = state.devices.some((device) => device.label)
        if (labelled) state.permission = 'granted'
        else if (state.permission !== 'denied') {
          const queried = await queryPermission()
          state.permission = queried ?? 'prompt'
        }
        const index = state.devices.findIndex((device) => device.deviceId === state.selected)
        state.selectedLabel = index === -1
          ? (state.selected === 'default' ? '系统默认输入' : state.selected)
          : labelFor(state.devices[index], index)
        emit()
        return { devices: state.devices, permission: state.permission, selected: state.selected }
      }

      /** `navigator.permissions` where the browser has it; null where it does not. */
      async function queryPermission() {
        try {
          if (!navigator.permissions || typeof navigator.permissions.query !== 'function') return null
          const status = await navigator.permissions.query({ name: 'microphone' })
          if (status.state === 'granted') return 'granted'
          if (status.state === 'denied') return 'denied'
          return 'prompt'
        } catch {
          return null
        }
      }

      /** Ask for the microphone once, so device names and recording both work. */
      async function requestPermission() {
        const opened = await openStream('default')
        if (opened.ok !== false) {
          state.permission = 'granted'
          // Labels are what permission buys; the open stream itself is not kept.
          closeStream()
          await refreshDevices()
        }
        return { permission: state.permission, error: opened.error }
      }

      function closeStream() {
        if (processor) {
          try {
            processor.disconnect()
          } catch {
            // Already disconnected.
          }
          processor.onaudioprocess = null
          processor = null
        }
        if (source) {
          try {
            source.disconnect()
          } catch {
            // Already disconnected.
          }
          source = null
        }
        if (analyser) {
          try {
            analyser.disconnect()
          } catch {
            // Already disconnected.
          }
          analyser = null
        }
        if (sink) {
          try {
            sink.disconnect()
          } catch {
            // Already disconnected.
          }
          sink = null
        }
        if (stream) {
          for (const track of stream.getTracks()) {
            try {
              track.stop()
            } catch {
              // A track the browser already ended needs no second stop.
            }
          }
          stream = null
        }
        streamDevice = null
        emit()
      }

      async function ensureContext() {
        if (!context) {
          const Ctor = window.AudioContext || window.webkitAudioContext
          if (!Ctor) throw new Error('这个页面没有 Web Audio（AudioContext 缺失）')
          context = new Ctor()
        }
        if (context.state === 'suspended') await context.resume().catch(() => undefined)
        state.sourceRate = Math.round(context.sampleRate)
        return context
      }

      /**
       * Open (or reuse) the capture stream for one device.
       * @param deviceId a deviceId, "default", or undefined for the remembered pick
       * @param options `keep` — leave the stream open afterwards (the caller records)
       */
      async function openStream(deviceId, options = {}) {
        const wanted = deviceId === undefined || deviceId === null || deviceId === ''
          ? state.selected
          : String(deviceId)
        const media = navigator.mediaDevices
        if (!media || typeof media.getUserMedia !== 'function') {
          state.permission = 'unsupported'
          state.error = '这个页面没有麦克风接口（getUserMedia 缺失）'
          emit()
          return { ok: false, error: state.error }
        }
        if (stream && streamDevice === wanted && stream.getAudioTracks().some((track) => track.readyState === 'live')) {
          await ensureContext()
          attach(stream)
          return { ok: true, deviceId: wanted }
        }
        if (stream) closeStream()
        const base = {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        }
        let next = null
        let usedWanted = wanted
        try {
          next = await media.getUserMedia({
            audio: wanted === 'default' ? base : { ...base, deviceId: { exact: wanted } },
          })
        } catch (error) {
          const name = error && error.name ? error.name : ''
          if (name === 'OverconstrainedError' || name === 'NotFoundError') {
            // The remembered device is gone: fall back to the system default once.
            usedWanted = 'default'
            try {
              next = await media.getUserMedia({ audio: base })
            } catch (fallbackError) {
              return failedPermission(fallbackError)
            }
          } else {
            return failedPermission(error)
          }
        }
        stream = next
        streamDevice = usedWanted
        state.permission = 'granted'
        state.error = ''
        for (const track of stream.getAudioTracks()) {
          track.addEventListener('ended', () => {
            if (stream && stream.getAudioTracks().every((entry) => entry.readyState === 'ended')) {
              closeStream()
            }
          })
        }
        await ensureContext()
        attach(stream)
        if (!state.devices.some((device) => device.placeholder !== true && device.label)) {
          // A granted stream usually makes the browser reveal real device names;
          // Windows sometimes only exposes the default endpoint, so this is a
          // refresh, not a requirement.
          void refreshDevices().catch(() => undefined)
        }
        if (usedWanted !== wanted) {
          state.selected = usedWanted
          writeLocal(LS_DEVICE, usedWanted)
          await refreshDevices()
        }
        emit()
        return { ok: true, deviceId: usedWanted }
      }

      function failedPermission(error) {
        const name = error && error.name ? error.name : ''
        if (name === 'NotAllowedError' || name === 'SecurityError') {
          state.permission = 'denied'
          state.error = '麦克风权限被拒绝：在打开 DSH 的窗口里允许麦克风，然后重试。'
        } else if (name === 'NotFoundError' || /device not found/i.test(messageOf(error))) {
          state.error = '打开麦克风失败：系统没有给出可用的录音设备（未接入、被禁用，或音频服务刚启动）。接上麦克风后点「刷新」再试。'
        } else if (name === 'NotReadableError') {
          state.error = '麦克风被别的程序占用（或设备不可读），关掉占用它的程序再试。'
        } else {
          state.error = `打开麦克风失败：${messageOf(error)}`
        }
        emit()
        return { ok: false, error: state.error, permission: state.permission }
      }

      /** Wire the analyser (and, later, the recorder) onto the live stream. */
      function attach(nextStream) {
        if (analyser && source) return
        const ctx = context
        source = ctx.createMediaStreamSource(nextStream)
        analyser = ctx.createAnalyser()
        analyser.fftSize = 2048
        analyser.smoothingTimeConstant = 0.35
        meterBuf = new Float32Array(analyser.fftSize)
        source.connect(analyser)
      }

      /** One instantaneous level reading from the analyser. */
      function readMeter() {
        if (!analyser || !meterBuf) return null
        analyser.getFloatTimeDomainData(meterBuf)
        let sum = 0
        let peak = 0
        for (let i = 0; i < meterBuf.length; i += 1) {
          const value = meterBuf[i]
          sum += value * value
          const magnitude = Math.abs(value)
          if (magnitude > peak) peak = magnitude
        }
        const rms = Math.sqrt(sum / meterBuf.length)
        return { rms, peak, dbfs: dbfsOf(rms), peakDbfs: dbfsOf(peak), at: Date.now() }
      }

      /** Recompute `state.level` while idle, so the panel bar has something to show. */
      function startMeter(intervalMs = 120) {
        stopMeter()
        meterTimer = window.setInterval(() => {
          if (session) return
          const meter = readMeter()
          if (!meter) return
          state.level = { ...meter, silent: meter.dbfs < (readPrefs().threshold ?? -45) }
          emit()
        }, intervalMs)
      }

      function stopMeter() {
        if (meterTimer !== null) {
          window.clearInterval(meterTimer)
          meterTimer = null
        }
      }

      /**
       * Remember where captured PCM should go. The host reports it on every state,
       * so the page follows a changed address without a reload.
       */
      function setStreamTarget(target) {
        if (!target || typeof target !== 'object') return
        const url = String(target.url ?? '').trim()
        const localUrl = String(target.localUrl ?? '').trim()
        state.stream.enabled = target.enabled !== false
        state.stream.url = url
        state.stream.local = Boolean(url && localUrl && url.replace(/\/+$/, '') === localUrl.replace(/\/+$/, ''))
        emit()
      }

      /** Open the relay socket for one capture; null when streaming is off or refused. */
      async function prepareStream(plan) {
        if (!state.stream.enabled || !state.stream.url) return null
        if (typeof window.WebSocket !== 'function') return null
        const url = state.stream.url
        let socket
        try {
          socket = new window.WebSocket(url)
        } catch (error) {
          state.stream.error = `连不上 WS 服务：${messageOf(error)}`
          emit()
          return null
        }
        socket.binaryType = 'arraybuffer'
        const conn = {
          socket,
          url,
          local: state.stream.local,
          transcribe: plan.transcribe === true,
          sent: 0,
          transcript: null,
          error: '',
          onDone: null,
          streamer: createStreamer(context ? context.sampleRate : 48_000, 16_000),
        }
        wsConn = conn
        const opened = await new Promise((resolve) => {
          const timer = window.setTimeout(() => resolve(false), 1500)
          socket.onopen = () => {
            window.clearTimeout(timer)
            resolve(true)
          }
          socket.onerror = () => {
            window.clearTimeout(timer)
            resolve(false)
          }
        })
        if (!opened) {
          conn.error = `连不上 ${url}`
          try {
            socket.close()
          } catch {
            // A socket that never opened needs no second close.
          }
          wsConn = null
          state.stream.connected = false
          state.stream.error = conn.error
          emit()
          return null
        }
        socket.onmessage = (event) => {
          let payload
          try {
            payload = JSON.parse(String(event.data))
          } catch {
            return
          }
          if (payload.type === 'transcript') {
            conn.transcript = payload
            state.stream.text = String(payload.text ?? '')
            state.stream.at = Date.now()
            conn.onDone?.()
            emit()
            return
          }
          if (payload.type === 'error') {
            conn.error = String(payload.error ?? 'WS 服务报错')
            state.stream.error = conn.error
            conn.onDone?.()
            emit()
            return
          }
          if (payload.type === 'empty') conn.onDone?.()
        }
        socket.onclose = () => {
          state.stream.connected = false
          conn.onDone?.()
          emit()
        }
        socket.send(JSON.stringify({
          type: 'start',
          sampleRate: 16_000,
          channels: 1,
          format: 's16le',
          transcribe: conn.transcribe,
        }))
        state.stream.connected = true
        state.stream.bytes = 0
        state.stream.error = ''
        emit()
        return conn
      }

      /** Stream one capture block to the relay, resampled to 16 kHz. */
      function pushStream(conn, block, gain) {
        if (!conn || conn.socket.readyState !== 1) return
        const floats = conn.streamer(block)
        if (floats.length === 0) return
        const bytes = pcmBytesOf(floats, gain)
        try {
          conn.socket.send(bytes)
        } catch (error) {
          conn.error = `发送失败：${messageOf(error)}`
          return
        }
        conn.sent += bytes.length
        state.stream.bytes = conn.sent
      }

      /** Close the relay socket, waiting for its transcript when one was asked for. */
      async function finishStream(result) {
        const conn = wsConn
        wsConn = null
        if (!conn) return
        // Silence is not worth an HTTP call (and a recognizer would invent words):
        // tell the relay to drop the buffer instead of finalizing it.
        const silentAbort = result.silent === true && conn.transcribe
        try {
          if (conn.socket.readyState === 1) {
            conn.socket.send(JSON.stringify({ type: silentAbort ? 'abort' : 'end' }))
          }
        } catch {
          // A socket that already died needs no end frame.
        }
        if (!silentAbort && conn.transcribe && conn.local) {
          const answer = await new Promise((resolve) => {
            if (conn.transcript || conn.error) {
              resolve(conn.transcript)
              return
            }
            const timer = window.setTimeout(() => resolve(conn.transcript || null), 20000)
            conn.onDone = () => {
              window.clearTimeout(timer)
              resolve(conn.transcript || null)
            }
          })
          if (answer) {
            result.streamTranscript = String(answer.text ?? '')
            result.stream = {
              type: 'transcript',
              provider: answer.provider ?? null,
              model: answer.model ?? null,
              serviceMs: answer.serviceMs ?? null,
              url: conn.url,
              bytes: conn.sent,
            }
          }
        }
        if (conn.error) {
          result.stream = { type: 'error', error: conn.error, url: conn.url, bytes: conn.sent }
          state.stream.error = conn.error
        }
        try {
          conn.socket.close()
        } catch {
          // Already closing.
        }
        state.stream.connected = false
        emit()
      }

      /**
       * Start one capture.
       * @param mode "record" | "level"
       * @param plan `seconds`, `silenceMs`, `threshold`, `gain`, `device`, `transcribe`
       */
      async function startCapture(mode, plan) {
        if (session) throw new Error('已经在采集了：先等一下，或用 listen_stop 停止')
        const opened = await openStream(plan.device, { keep: true })
        if (opened.ok === false) throw new Error(opened.error ?? '打开麦克风失败')
        const conn = mode === 'record' ? await prepareStream(plan) : null
        const ctx = context
        processor = ctx.createScriptProcessor(4096, 1, 1)
        sink = ctx.createGain()
        sink.gain.value = 0
        processor.connect(sink)
        sink.connect(ctx.destination)
        const blockMs = (4096 / ctx.sampleRate) * 1000
        session = {
          mode,
          plan,
          chunks: [],
          frames: 0,
          silenceMs: 0,
          startedAt: Date.now(),
          blockMs,
          timer: null,
          resolve: null,
          reject: null,
        }
        state.capturing = { active: true, mode, startedAt: Date.now(), ms: 0 }
        state.error = ''
        processor.onaudioprocess = (event) => {
          if (!session) return
          const input = event.inputBuffer.getChannelData(0)
          const copy = new Float32Array(input.length)
          copy.set(input)
          session.chunks.push(copy)
          session.frames += copy.length
          let sum = 0
          let peak = 0
          for (let i = 0; i < copy.length; i += 1) {
            sum += copy[i] * copy[i]
            const magnitude = Math.abs(copy[i])
            if (magnitude > peak) peak = magnitude
          }
          const rms = Math.sqrt(sum / copy.length)
          const dbfs = dbfsOf(rms)
          const threshold = Number(session.plan.threshold ?? -45)
          state.level = { rms, peak, dbfs, peakDbfs: dbfsOf(peak), at: Date.now(), silent: dbfs < threshold }
          if (conn) pushStream(conn, copy, Number(session.plan.gain) || 1)
          const elapsed = Date.now() - session.startedAt
          if (session.mode === 'record' && Number(session.plan.silenceMs) > 0) {
            if (dbfs < threshold) session.silenceMs += session.blockMs
            else session.silenceMs = 0
            if (session.silenceMs >= Number(session.plan.silenceMs) && elapsed > 600) {
              void finish('silence')
              return
            }
          }
          if (Math.round(elapsed) % 200 < session.blockMs) emit()
        }
        source.connect(processor)
        session.timer = window.setTimeout(() => {
          void finish('time')
        }, Math.round(plan.seconds * 1000))
        emit()
      }

      /** Stop the capture, build the result, and answer whoever asked for it. */
      async function finish(reason) {
        const current = session
        if (!current) return null
        session = null
        if (current.timer !== null) window.clearTimeout(current.timer)
        if (processor) {
          try {
            processor.disconnect()
          } catch {
            // Already disconnected.
          }
          processor.onaudioprocess = null
        }
        if (sink) {
          try {
            sink.disconnect()
          } catch {
            // Already disconnected.
          }
          sink = null
        }
        state.capturing = { active: false, mode: '', startedAt: 0, ms: 0 }
        const sourceRate = context ? context.sampleRate : 48_000
        const durationMs = Date.now() - current.startedAt
        const total = current.frames
        const flat = new Float32Array(total)
        let at = 0
        for (const chunk of current.chunks) {
          flat.set(chunk, at)
          at += chunk.length
        }
        const gain = Number(current.plan.gain) || 1
        let sum = 0
        let peak = 0
        for (let i = 0; i < flat.length; i += 1) {
          const value = flat[i] * gain
          sum += value * value
          const magnitude = Math.abs(value)
          if (magnitude > peak) peak = magnitude
        }
        const rms = total > 0 ? Math.sqrt(sum / total) : 0
        const rmsDbfs = dbfsOf(rms)
        const peakDbfs = dbfsOf(peak)
        const threshold = Number(current.plan.threshold ?? -45)
        const silent = rmsDbfs < threshold
        state.level = { rms, peak, dbfs: rmsDbfs, peakDbfs, at: Date.now(), silent }
        const result = {
          ok: true,
          mode: current.mode,
          reason,
          durationMs,
          frames: total,
          sourceSampleRate: sourceRate,
          rmsDbfs,
          peakDbfs,
          silent,
          deviceLabel: state.selectedLabel,
        }
        if (current.mode === 'record' && total > 0) {
          const targetRate = 16_000
          const resampled = resample(flat, sourceRate, targetRate)
          const pcm = new Int16Array(resampled.length)
          for (let i = 0; i < resampled.length; i += 1) {
            const value = clamp(resampled[i] * gain, -1, 1)
            pcm[i] = Math.round(value < 0 ? value * 32768 : value * 32767)
          }
          const bytes = wavBytes(pcm, targetRate, 1)
          result.audioBase64 = base64Of(bytes)
          result.bytes = bytes.length
          result.sampleRate = targetRate
          result.channels = 1
          state.last = {
            durationMs,
            bytes: bytes.length,
            rmsDbfs,
            silent,
            at: Date.now(),
          }
        }
        // Every capture releases the microphone: a live input indicator is not a
        // decoration people want left on. The next capture reopens it.
        closeStream()
        emit()
        if (current.mode === 'record') await finishStream(result)
        if (current.resolve) current.resolve(result)
        return result
      }

      /** Record once; resolves when the capture ends. */
      function record(plan) {
        return new Promise((resolve, reject) => {
          startCapture('record', plan).then(
            () => {
              if (session) {
                session.resolve = resolve
                session.reject = reject
              }
            },
            (error) => reject(error),
          )
        })
      }

      /** Sample the level for a while; resolves with the level facts. */
      function level(plan) {
        return new Promise((resolve, reject) => {
          startCapture('level', plan).then(
            () => {
              if (session) {
                session.resolve = (result) => resolve({ ...result, level: { ...state.level } })
                session.reject = reject
              }
            },
            (error) => reject(error),
          )
        })
      }

      /** Stop whatever is capturing. */
      async function stop() {
        if (!session) {
          closeStream()
          return { ok: true, stopped: false }
        }
        await finish('stop')
        return { ok: true, stopped: true }
      }

      /** Choose a microphone by deviceId, label substring, or "default". */
      async function selectDevice(value) {
        const wanted = String(value ?? '').trim()
        if (!wanted) throw new Error('device 不能为空')
        let deviceId = 'default'
        if (wanted !== 'default') {
          const exact = state.devices.find((device) => device.deviceId === wanted)
          if (exact) deviceId = exact.deviceId
          else {
            const lowered = wanted.toLowerCase()
            const match = state.devices.find((device) => (device.label ?? '').toLowerCase().includes(lowered))
            if (match) deviceId = match.deviceId
            else throw new Error(`没有叫「${wanted}」的输入设备；先运行 listen_devices 看可选项`)
          }
        }
        if (state.devices.length === 0) await refreshDevices()
        state.selected = deviceId
        const index = state.devices.findIndex((device) => device.deviceId === deviceId)
        state.selectedLabel = index === -1 ? (deviceId === 'default' ? '系统默认输入' : deviceId) : labelFor(state.devices[index], index)
        writeLocal(LS_DEVICE, deviceId)
        if (stream && streamDevice !== deviceId) closeStream()
        emit()
        return { selected: state.selected, selectedLabel: state.selectedLabel }
      }

      function setGain(value) {
        state.gain = clamp(Number(value) || 1, 0.1, 8)
        writeLocal(LS_GAIN, state.gain)
        writePrefs({ gain: state.gain })
        emit()
        return { gain: state.gain }
      }

      return {
        state, snapshot, subscribe, emit, labelFor,
        refreshDevices, requestPermission, selectDevice, setGain, setStreamTarget,
        openStream, closeStream, startMeter, stopMeter, readMeter,
        record, level, stop,
      }
    }

    // One engine and one poll loop per page, shared by every instance of this
    // module: a live plugin toggle can evaluate the module twice, and two engines
    // would fight over the same microphone (and two pumps would split the queue).
    const SHARED_KEY = '__dshListenShared__'
    const shared = (() => {
      const existing = window[SHARED_KEY]
      if (existing && existing.engine) return existing
      const created = {
        engine: createEngine(),
        started: false,
        pumping: false,
        lastTick: 0,
        heartbeat: null,
        pollFailures: 0,
        current: null,
        lastOp: null,
        lastStateAt: 0,
        serviceCache: null,
        serviceCacheAt: 0,
      }
      window[SHARED_KEY] = created
      return created
    })()

    const engine = shared.engine

    // ------------------------------------------------------------ bridge

    function statePayload() {
      const snap = engine.snapshot()
      snap.client = CLIENT
      snap.boot = BOOT
      const current = shared.current
      if (current) snap.busy = { op: current.op, since: current.since, ms: Date.now() - current.since }
      if (shared.lastOp) snap.lastOp = { ...shared.lastOp }
      return snap
    }

    async function postReport(body) {
      try {
        await fetch(`${API}/report`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client: CLIENT, state: statePayload(), ...body }),
          cache: 'no-store',
          credentials: 'same-origin',
        })
      } catch {
        // The pump notices the broken bridge on its next poll.
      }
    }

    async function report(body) {
      await postReport(body)
    }

    /** Per-operation budget: a capture that never settles must not eat the queue. */
    function budgetFor(op, payload) {
      if (op === 'record' || op === 'level') {
        return Math.round((Number(payload.seconds) || 5) * 1000) + 12_000
      }
      return 12_000
    }

    function withBudget(work, ms, op) {
      return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
          reject(new Error(`页面执行 ${op} 超时（${Math.round(ms / 1000)} 秒）：采集引擎没有返回`))
        }, ms)
        Promise.resolve(work).then(
          (value) => {
            window.clearTimeout(timer)
            resolve(value)
          },
          (error) => {
            window.clearTimeout(timer)
            reject(error)
          },
        )
      })
    }

    /** Run one host command and answer it. */
    async function runCommand(command) {
      const op = String(command.op || '')
      const payload = command.payload && typeof command.payload === 'object' ? command.payload : {}
      const startedAt = Date.now()
      shared.current = { op, since: startedAt }
      try {
        const work = (async () => {
          if (op === 'refresh') {
            const result = await engine.refreshDevices()
            return { devices: result.devices.length, selected: engine.state.selected, permission: engine.state.permission }
          }
          if (op === 'select') return engine.selectDevice(payload.device)
          if (op === 'level') return engine.level({
            seconds: payload.seconds,
            gain: payload.gain ?? engine.state.gain,
            threshold: payload.threshold ?? readPrefs().threshold,
            device: payload.device,
          })
          if (op === 'record') {
            return engine.record({
              seconds: payload.seconds,
              silenceMs: payload.silenceMs,
              threshold: payload.threshold,
              gain: payload.gain,
              device: payload.device,
              transcribe: payload.transcribe === true,
            })
          }
          if (op === 'stop') return engine.stop()
          throw new Error(`unknown op "${op}"`)
        })()
        const data = await withBudget(work, budgetFor(op, payload), op)
        await postReport({ kind: 'result', cmdId: command.id, ok: true, data })
        shared.lastOp = { op, ms: Date.now() - startedAt, ok: true }
      } catch (error) {
        shared.lastOp = { op, ms: Date.now() - startedAt, ok: false, error: messageOf(error) }
        await postReport({ kind: 'result', cmdId: command.id, ok: false, error: messageOf(error) })
      } finally {
        shared.current = null
      }
    }

    async function pump() {
      for (;;) {
        shared.lastTick = Date.now()
        let answer
        try {
          const response = await fetch(`${API}/next?wait=20000&client=${CLIENT}&boot=${BOOT}`, {
            cache: 'no-store',
            credentials: 'same-origin',
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          answer = await response.json()
          shared.pollFailures = 0
        } catch {
          shared.pollFailures += 1
          await delay(Math.min(10000, 500 * 2 ** Math.min(shared.pollFailures, 4)))
          continue
        }
        if (answer && answer.inactive === true) {
          // Another (newer) page instance owns the queue: stay quiet and cheap.
          await delay(3000)
          continue
        }
        const commands = Array.isArray(answer && answer.cmds) ? answer.cmds : []
        for (const command of commands) await runCommand(command)
        // The relay address and its state ride along on every poll, so the page
        // follows a changed address (or a restarted listener) without a reload.
        if (answer && answer.ws) engine.setStreamTarget(answer.ws)
        // A fresh Host (a live toggle, a restart) starts with no state, and only a
        // report makes its tools able to answer without running a command first.
        if (Date.now() - shared.lastStateAt > 20000) {
          shared.lastStateAt = Date.now()
          await report({ kind: 'state' })
        }
      }
    }

    /** Run one pump per page; a second module instance reuses the running one. */
    function startPump() {
      if (shared.pumping && Date.now() - shared.lastTick < 45000) return
      shared.pumping = true
      shared.lastTick = Date.now()
      void pump().catch(() => {
        shared.pumping = false
      })
    }

    /** Watchdog: a pump that stalled (route gone during a live toggle) is replaced. */
    function ensureHeartbeat() {
      if (shared.heartbeat !== null) return
      shared.heartbeat = window.setInterval(() => {
        // One poll is held for up to 20 s, so anything older than 25 s is a stall.
        if (!shared.pumping || Date.now() - shared.lastTick > 25000) startPump()
      }, 15000)
    }

    /** Make sure the page is reachable, whatever mount point woke this module. */
    function ensureBridge() {
      ensureHeartbeat()
      // A live plugin toggle can re-evaluate this module while the previous pump is
      // gone; without this the stale `pumping` flag would delay recovery by 45 s.
      if (shared.pumping && shared.lastTick > 0 && Date.now() - shared.lastTick > 25000) {
        shared.pumping = false
      }
      if (!shared.started) {
        shared.started = true
        void (async () => {
          try {
            await engine.refreshDevices()
          } catch {
            // A page without media devices still answers commands and says so.
          }
          await report({ kind: 'state' })
          shared.lastStateAt = Date.now()
        })()
      }
      startPump()
    }

    // ------------------------------------------------------------ styling

    const S = {
      root: { display: 'flex', flexDirection: 'column', gap: 14, padding: '4px 2px 24px', fontSize: 13, lineHeight: 1.55 },
      card: { border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))', borderRadius: 10, padding: '12px 14px' },
      head: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 },
      title: { fontWeight: 600, fontSize: 13 },
      sub: { opacity: 0.65, fontSize: 12 },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, wordBreak: 'break-all', opacity: 0.75 },
      dot: (tone) => ({
        width: 8,
        height: 8,
        borderRadius: 8,
        flex: '0 0 auto',
        background: tone === 'ok' ? '#22b573' : tone === 'bad' ? '#b9382f' : '#9aa0a6',
      }),
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 },
      label: { fontSize: 12, opacity: 0.7 },
      select: {
        flex: '1 1 220px',
        minWidth: 0,
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
      },
      input: {
        flex: '1 1 180px',
        minWidth: 0,
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
      },
      area: {
        width: '100%',
        minHeight: 64,
        padding: '8px 10px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        resize: 'vertical',
      },
      btn: { padding: '5px 11px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', fontSize: 12 },
      btnPrimary: { padding: '5px 11px', borderRadius: 6, border: '1px solid transparent', background: 'var(--dsw-alias-accent, #4c6ef5)', color: '#fff', font: 'inherit', cursor: 'pointer', fontSize: 12 },
      btnDisabled: { opacity: 0.5, cursor: 'default' },
      msg: (kind) => ({
        padding: '6px 10px',
        borderRadius: 6,
        fontSize: 12,
        marginTop: 4,
        background: kind === 'error' ? 'rgba(185,56,47,.12)' : kind === 'ok' ? 'rgba(34,181,115,.12)' : 'rgba(128,128,128,.12)',
      }),
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '10px 16px' },
      field: { display: 'flex', flexDirection: 'column', gap: 2 },
      value: { fontSize: 13, wordBreak: 'break-word', overflowWrap: 'anywhere' },
      note: { fontSize: 12, opacity: 0.7, marginTop: 6 },
      range: { flex: '1 1 160px', accentColor: 'var(--dsw-alias-accent, #4c6ef5)' },
      /** A column of cards, without the section padding: used inside a tab. */
      stack: { display: 'flex', flexDirection: 'column', gap: 14 },
      tabs: {
        display: 'flex',
        gap: 4,
        padding: 3,
        marginBottom: 4,
        borderRadius: 9,
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))',
        background: 'rgba(128,128,128,.06)',
      },
      tab: {
        flex: '1 1 0',
        padding: '6px 12px',
        borderRadius: 7,
        border: '1px solid transparent',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
        opacity: 0.72,
      },
      tabActive: {
        opacity: 1,
        fontWeight: 600,
        background: 'var(--dsw-alias-bg-elevated, rgba(128,128,128,.16))',
        borderColor: 'var(--dsw-alias-border-subtle, rgba(128,128,128,.35))',
      },
      meter: {
        position: 'relative',
        height: 10,
        borderRadius: 6,
        overflow: 'hidden',
        background: 'rgba(128,128,128,.18)',
        flex: '1 1 200px',
        minWidth: 120,
      },
      meterFill: (percent, hot) => ({
        position: 'absolute',
        inset: '0 auto 0 0',
        width: `${percent}%`,
        background: hot ? '#d9480f' : '#22b573',
        transition: 'width 90ms linear',
      }),
    }

    function field(label, value) {
      return h('div', { style: S.field },
        h('span', { style: S.label }, label),
        h('span', { style: S.value }, value === undefined || value === null || value === '' ? '—' : String(value)))
    }

    // ------------------------------------------------------------ view

    function useEngineState() {
      const [snap, setSnap] = React.useState(() => engine.snapshot())
      React.useEffect(() => engine.subscribe(setSnap), [])
      return snap
    }

    function useBridgeState() {
      const [bridge, setBridge] = React.useState({ connected: false, pageSeenMsAgo: null, checked: false })
      React.useEffect(() => {
        let alive = true
        async function read() {
          try {
            const response = await fetch(`${API}/state`, { cache: 'no-store', credentials: 'same-origin' })
            const body = await response.json()
            if (!alive) return
            if (body.ws) engine.setStreamTarget(body.ws)
            setBridge({ connected: body.connected === true, pageSeenMsAgo: body.pageSeenMsAgo ?? null, checked: true })
          } catch {
            if (alive) setBridge({ connected: false, pageSeenMsAgo: null, checked: true })
          }
        }
        read()
        const timer = window.setInterval(read, 4000)
        return () => {
          alive = false
          window.clearInterval(timer)
        }
      }, [])
      return bridge
    }

    /** Percent height of the level bar: -60 dBFS maps to 0, 0 dBFS to 100. */
    function meterPercent(dbfs) {
      if (dbfs === null || dbfs === undefined || !Number.isFinite(dbfs)) return 0
      return Math.round(clamp((dbfs + 60) / 60, 0, 1) * 100)
    }

    function permissionText(permission) {
      if (permission === 'granted') return '已授权'
      if (permission === 'denied') return '被拒绝'
      if (permission === 'prompt') return '待授权'
      if (permission === 'unsupported') return '不支持'
      return '未知'
    }

    function DevicePanel() {
      const snap = useEngineState()
      const bridge = useBridgeState()
      const [busy, setBusy] = React.useState('')
      const [message, setMessage] = React.useState(null)
      const [prefs, setPrefs] = React.useState(() => readPrefs())
      const [clip, setClip] = React.useState(null)
      const [transcript, setTranscript] = React.useState('')
      const [wsForm, setWsForm] = React.useState({ url: '', enabled: true, loaded: false })
      const clipUrl = React.useRef(null)

      React.useEffect(() => {
        ensureBridge()
        engine.startMeter(120)
        let alive = true
        void (async () => {
          try {
            const response = await fetch(`${API}/service/config`, { cache: 'no-store', credentials: 'same-origin' })
            const body = await response.json()
            if (!alive || !response.ok) return
            setWsForm({ url: body.wsUrl ?? '', enabled: body.streamWs !== false, loaded: true })
          } catch {
            // The service half may be off; the field then shows the default.
            if (alive) setWsForm((current) => ({ ...current, loaded: true }))
          }
        })()
        return () => {
          alive = false
          engine.stopMeter()
          if (clipUrl.current) window.URL.revokeObjectURL(clipUrl.current)
        }
      }, [])

      function releaseClip() {
        if (clipUrl.current) {
          try {
            window.URL.revokeObjectURL(clipUrl.current)
          } catch {
            // Already revoked.
          }
          clipUrl.current = null
        }
      }

      async function guard(name, work) {
        setBusy(name)
        setMessage(null)
        try {
          await work()
        } catch (error) {
          setMessage({ kind: 'error', text: messageOf(error) })
        } finally {
          setBusy('')
        }
      }

      const selectedLabel = (() => {
        if (snap.selected === 'default') return '系统默认输入'
        const index = snap.devices.findIndex((device) => device.deviceId === snap.selected)
        if (index === -1) return snap.selectedLabel || snap.selected || '系统默认输入'
        return engine.labelFor(snap.devices[index], index)
      })()

      const percent = meterPercent(snap.level ? snap.level.dbfs : null)
      const capturing = snap.capturing && snap.capturing.active

      return h('div', { style: S.stack, 'data-dsh-listen': 'device' },

        // ---- status
        h('div', { style: S.card },
          h('div', { style: S.head },
            h('span', { style: S.dot(bridge.connected ? 'ok' : bridge.checked ? 'bad' : null) }),
            h('span', { style: S.title }, '音频输入'),
            h('span', { style: S.sub }, bridge.connected ? '网页端已连接' : bridge.checked ? '网页端未连接' : '正在连接…'),
            h('span', { style: S.sub }, `麦克风 ${permissionText(snap.permission)}`),
            capturing ? h('span', { style: S.sub }, `采集中 ${Math.round((snap.capturing.ms ?? 0) / 1000)} 秒`) : null),
          h('div', { style: S.grid },
            field('当前麦克风', selectedLabel),
            field('采样率', snap.sourceRate ? `${snap.sourceRate} Hz → 16000 Hz` : '—'),
            field('输入设备', `${snap.devices.length} 个`),
            field('软件增益', `${snap.gain.toFixed(2)}×`)),
          snap.error ? h('div', { style: S.msg('error') }, snap.error) : null),

        // ---- device
        h('div', { style: S.card },
          h('div', { style: S.head }, h('span', { style: S.title }, '选择麦克风')),
          h('div', { style: S.row },
            h('select', {
              style: S.select,
              value: snap.selected || 'default',
              'aria-label': '输入设备',
              onChange: (event) => {
                const value = event.target.value
                guard('select', async () => {
                  await engine.selectDevice(value)
                })
              },
            }, snap.devices.map((device, index) => h('option', {
              key: device.deviceId || `d${index}`,
              value: device.deviceId || 'default',
            }, engine.labelFor(device, index)))),
            h('button', {
              type: 'button',
              style: busy === 'refresh' ? { ...S.btn, ...S.btnDisabled } : S.btn,
              disabled: busy === 'refresh',
              onClick: () => guard('refresh', async () => {
                const result = await engine.refreshDevices()
                setMessage({ kind: 'ok', text: `读到 ${result.devices.length} 个输入设备` })
              }),
            }, '刷新'),
            h('button', {
              type: 'button',
              style: busy === 'permission' ? { ...S.btnPrimary, ...S.btnDisabled } : S.btnPrimary,
              disabled: busy === 'permission',
              onClick: () => guard('permission', async () => {
                const result = await engine.requestPermission()
                if (result.error) throw new Error(result.error)
                setMessage({ kind: 'ok', text: '麦克风已授权' })
              }),
            }, '请求麦克风权限')),
          h('div', { style: S.note }, '设备名要授权之后才会出现；录音发生在打开的这个页面里，Host 本身没有麦克风。')),

        // ---- audio -> text websocket
        h('div', { style: S.card, 'data-dsh-listen': 'stream' },
          h('div', { style: S.head },
            h('span', { style: S.dot(snap.stream.error ? 'bad' : snap.stream.enabled ? (snap.stream.connected ? 'ok' : null) : null) }),
            h('span', { style: S.title }, '音频转文本 WS'),
            h('span', { style: S.sub }, snap.stream.enabled
              ? (snap.stream.connected ? '正在推流' : '已启用')
              : '已关闭'),
            snap.stream.local ? h('span', { style: S.sub }, '指向本地中继') : null),
          h('div', { style: S.row },
            h('span', { style: S.label }, '服务地址'),
            h('input', {
              style: S.input,
              value: wsForm.url,
              placeholder: 'ws://127.0.0.1:8766/',
              onChange: (event) => setWsForm({ ...wsForm, url: event.target.value }),
            })),
          h('div', { style: S.row },
            h('label', { style: { ...S.label, display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', {
                type: 'checkbox',
                checked: wsForm.enabled,
                onChange: (event) => setWsForm({ ...wsForm, enabled: event.target.checked }),
              }),
              '采集时把 PCM 推到这个地址'),
            h('button', {
              type: 'button',
              style: busy === 'ws' ? { ...S.btnPrimary, ...S.btnDisabled } : S.btnPrimary,
              disabled: busy === 'ws',
              onClick: () => guard('ws', async () => {
                const response = await fetch(`${API}/service/config`, {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ fields: { wsUrl: wsForm.url, streamWs: wsForm.enabled } }),
                  cache: 'no-store',
                  credentials: 'same-origin',
                })
                const body = await response.json()
                if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
                setMessage({ kind: 'ok', text: `已保存 WS 地址：${body.config?.wsUrl || wsForm.url}` })
                // Reflect it now instead of waiting for the next state poll.
                try {
                  const state = await fetch(`${API}/state`, { cache: 'no-store', credentials: 'same-origin' }).then((r) => r.json())
                  if (state && state.ws) engine.setStreamTarget(state.ws)
                } catch {
                  // The regular poll will carry it anyway.
                }
              }),
            }, '保存')),
          h('div', { style: S.note },
            snap.stream.enabled
              ? `状态：${snap.stream.connected ? '已连接' : (wsForm.loaded ? '空闲' : '读取中')}`
                + ` · 本轮已发送 ${Math.round((snap.stream.bytes ?? 0) / 1024)} KiB`
                + (snap.stream.at ? ` · 最近转写 ${new Date(snap.stream.at).toLocaleTimeString()}` : '')
              : '关闭时不推流，录音只走 Host 里那条 HTTP 转写。'),
          snap.stream.error ? h('div', { style: S.msg('error') }, snap.stream.error) : null,
          snap.stream.text ? h('textarea', { style: S.area, readOnly: true, value: snap.stream.text }) : null,
          h('div', { style: S.note },
            '采样率在做重采样后固定 16000 Hz、单声道、s16le。地址指向「服务」标签里的本地监听端口时，中继会收下 PCM、封成 WAV 再发给 HTTP 识别后端；指向外部流式识别服务时只负责推送。')),

        // ---- level
        h('div', { style: S.card },
          h('div', { style: S.head },
            h('span', { style: S.title }, '输入电平'),
            h('span', { style: S.sub }, snap.level && snap.level.dbfs !== null
              ? `${snap.level.dbfs.toFixed(1)} dBFS · 峰值 ${(snap.level.peakDbfs ?? -100).toFixed(1)}`
              : '还没有采样'),
            snap.level && snap.level.silent === true ? h('span', { style: S.sub }, '安静') : null),
          h('div', { style: S.row },
            h('div', { style: S.meter }, h('div', { style: S.meterFill(percent, percent > 88) })),
            h('button', {
              type: 'button',
              style: busy === 'monitor' ? { ...S.btn, ...S.btnDisabled } : S.btn,
              disabled: busy === 'monitor',
              onClick: () => guard('monitor', async () => {
                await engine.level({ seconds: 8, gain: snap.gain, threshold: prefs.threshold })
              }),
            }, '监听 8 秒')),
          h('div', { style: S.note }, '条走起来说明麦克风真的在收音；一直不动就是设备选错或系统里被静音了。')),

        // ---- test recording
        h('div', { style: S.card },
          h('div', { style: S.head },
            h('span', { style: S.title }, '试录'),
            h('span', { style: S.sub }, '录音在页面里采集，转写走「服务」标签配置的地址')),
          h('div', { style: S.row },
            h('span', { style: S.label }, '时长'),
            h('input', {
              style: { ...S.input, flex: '0 0 90px' },
              type: 'number',
              min: 0.5,
              max: 60,
              step: 0.5,
              value: prefs.seconds,
              onChange: (event) => setPrefs(writePrefs({ seconds: clamp(Number(event.target.value) || 4, 0.5, 60) })),
            }),
            h('span', { style: S.label }, '秒'),
            h('button', {
              type: 'button',
              style: capturing ? { ...S.btn, ...S.btnDisabled } : S.btnPrimary,
              disabled: capturing,
              onClick: () => guard('record', async () => {
                releaseClip()
                setTranscript('')
                setClip(null)
                const result = await engine.record({
                  seconds: prefs.seconds,
                  silenceMs: prefs.silenceMs,
                  threshold: prefs.threshold,
                  gain: snap.gain,
                })
                setClip(result)
                const bytes = bytesOfBase64(result.audioBase64)
                const blob = new Blob([bytes], { type: 'audio/wav' })
                clipUrl.current = window.URL.createObjectURL(blob)
                setMessage({
                  kind: 'ok',
                  text: `录到 ${(result.durationMs / 1000).toFixed(1)} 秒 · ${Math.round(result.bytes / 1024)} KiB · ${result.rmsDbfs.toFixed(1)} dBFS`
                    + (result.silent ? '（几乎全是静音）' : ''),
                })
              }),
            }, capturing ? '录音中…' : '开始录音'),
            capturing ? h('button', {
              type: 'button',
              style: S.btn,
              onClick: () => engine.stop().catch(() => undefined),
            }, '停止') : null),
          clip && clipUrl.current
            ? h('div', { style: S.row },
              h('audio', { controls: true, src: clipUrl.current, style: { flex: '1 1 240px', height: 32 } }),
              h('button', {
                type: 'button',
                style: busy === 'transcribe' ? { ...S.btn, ...S.btnDisabled } : S.btn,
                disabled: busy === 'transcribe',
                onClick: () => guard('transcribe', async () => {
                  const response = await fetch(`${API}/service/transcribe`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      audioBase64: clip.audioBase64,
                      filename: 'panel-clip.wav',
                      mime: 'audio/wav',
                      durationMs: clip.durationMs,
                      language: prefs.language || undefined,
                    }),
                    cache: 'no-store',
                    credentials: 'same-origin',
                  })
                  const body = await response.json()
                  if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
                  setTranscript(body.text ?? '')
                  setMessage({ kind: 'ok', text: `转写完成（${body.provider ?? '?'}${body.model ? ` · ${body.model}` : ''}，${body.ms ?? 0} ms）` })
                }),
              }, '转写这段'),
              h('a', {
                style: { ...S.btn, textDecoration: 'none' },
                href: clipUrl.current,
                download: 'dsh-listen-clip.wav',
              }, '下载'))
            : null,
          transcript ? h('textarea', { style: S.area, readOnly: true, value: transcript }) : null,
          message ? h('div', { style: S.msg(message.kind) }, message.text) : null),

        // ---- capture preferences
        h('div', { style: S.card },
          h('div', { style: S.head }, h('span', { style: S.title }, '采集参数')),
          h('div', { style: S.row },
            h('span', { style: S.label }, '增益'),
            h('input', {
              style: S.range,
              type: 'range',
              min: 0.1,
              max: 8,
              step: 0.1,
              value: snap.gain,
              onChange: (event) => engine.setGain(event.target.value),
            }),
            h('span', { style: S.value }, `${snap.gain.toFixed(2)}×`)),
          h('div', { style: S.row },
            h('span', { style: S.label }, '静音截断'),
            h('input', {
              style: { ...S.input, flex: '0 0 100px' },
              type: 'number',
              min: 0,
              max: 10000,
              step: 100,
              value: prefs.silenceMs,
              onChange: (event) => setPrefs(writePrefs({ silenceMs: clamp(Number(event.target.value) || 0, 0, 10_000) })),
            }),
            h('span', { style: S.label }, 'ms'),
            h('span', { style: S.label }, '静音阈值'),
            h('input', {
              style: { ...S.input, flex: '0 0 90px' },
              type: 'number',
              min: -90,
              max: 0,
              step: 1,
              value: prefs.threshold,
              onChange: (event) => setPrefs(writePrefs({ threshold: clamp(Number(event.target.value) || -45, -90, 0) })),
            }),
            h('span', { style: S.label }, 'dBFS')),
          h('div', { style: S.note }, '静音截断：录到这么久的安静就提前收尾；0 表示录满时长。这些值保存在这个浏览器里，agent 调用时的默认值来自插件配置。'),
          snap.last ? h('div', { style: S.note }, `上一次录音：${(snap.last.durationMs / 1000).toFixed(1)} 秒 · ${Math.round((snap.last.bytes ?? 0) / 1024)} KiB · ${(snap.last.rmsDbfs ?? -100).toFixed(1)} dBFS`) : null))
    }

    // ------------------------------------------------------------ service tab

    function useServiceConfig() {
      const [config, setConfig] = React.useState(null)
      const [error, setError] = React.useState('')
      const load = React.useCallback(async () => {
        try {
          const response = await fetch(`${API}/service/config`, { cache: 'no-store', credentials: 'same-origin' })
          const body = await response.json()
          if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
          setConfig(body)
          setError('')
          return body
        } catch (err) {
          setError(messageOf(err))
          return null
        }
      }, [])
      React.useEffect(() => {
        void load()
      }, [load])
      return { config, setConfig, error, load }
    }

    function ServicePanel() {
      const { config, setConfig, error, load } = useServiceConfig()
      const [busy, setBusy] = React.useState('')
      const [message, setMessage] = React.useState(null)
      const [reach, setReach] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [prefs] = React.useState(() => readPrefs())
      const [transcript, setTranscript] = React.useState('')
      const [ws, setWs] = React.useState(null)
      const [wsPort, setWsPort] = React.useState('8766')
      const [wsBusy, setWsBusy] = React.useState('')
      const wsPortTouched = React.useRef(false)

      React.useEffect(() => {
        let alive = true
        async function read() {
          try {
            const response = await fetch(`${API}/ws`, { cache: 'no-store', credentials: 'same-origin' })
            const body = await response.json()
            if (!alive) return
            setWs(body)
            if (!wsPortTouched.current) {
              const port = body.requestedPort ?? body.port
              if (port !== undefined && port !== null) setWsPort(String(port))
            }
          } catch {
            if (alive) setWs({ running: false, error: '读取 WS 监听状态失败' })
          }
        }
        void read()
        const timer = window.setInterval(read, 5000)
        return () => {
          alive = false
          window.clearInterval(timer)
        }
      }, [])

      async function wsAction(kind) {
        setWsBusy(kind)
        setMessage(null)
        try {
          const port = Number(wsPort)
          if (kind === 'start' && (!Number.isInteger(port) || port < 0 || port > 65535)) {
            throw new Error('端口必须是 0..65535 的整数（0 = 让系统分配）')
          }
          const path = kind === 'start' ? '/ws/start' : kind === 'stop' ? '/ws/stop' : '/ws/kick'
          const init = kind === 'start'
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port }) }
            : { method: 'POST' }
          const response = await fetch(`${API}${path}`, { ...init, cache: 'no-store', credentials: 'same-origin' })
          const body = await response.json()
          if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
          setWs(body)
          if (kind === 'start') setMessage({ kind: 'ok', text: `WS 监听已启动：${body.url ?? `端口 ${body.port}`}` })
          else if (kind === 'stop') setMessage({ kind: 'ok', text: 'WS 监听已停止' })
          else setMessage({ kind: 'ok', text: `已断开 ${body.kicked ?? 0} 个生产者` })
        } catch (err) {
          setMessage({ kind: 'error', text: messageOf(err) })
        } finally {
          setWsBusy('')
        }
      }

      React.useEffect(() => {
        if (!config || form !== null) return
        setForm({
          provider: config.provider ?? 'openai',
          baseUrl: config.baseUrl ?? '',
          path: config.path ?? '',
          token: '',
          model: config.model ?? '',
          language: config.language ?? '',
          prompt: config.prompt ?? '',
          responseFormat: config.responseFormat ?? 'json',
          timeoutMs: config.timeoutMs ?? 60000,
          archive: config.archive === true,
        })
      }, [config, form])

      function patch(key, value) {
        setForm((current) => ({ ...(current ?? {}), [key]: value }))
      }

      async function guard(name, work) {
        setBusy(name)
        setMessage(null)
        try {
          await work()
        } catch (err) {
          setMessage({ kind: 'error', text: messageOf(err) })
        } finally {
          setBusy('')
        }
      }

      async function save() {
        if (!form) return
        const fields = {
          provider: form.provider,
          baseUrl: form.baseUrl,
          path: form.path,
          model: form.model,
          language: form.language,
          prompt: form.prompt,
          responseFormat: form.responseFormat,
          timeoutMs: Number(form.timeoutMs),
          archive: form.archive === true,
        }
        if (form.token) fields.token = form.token
        const response = await fetch(`${API}/service/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields }),
          cache: 'no-store',
          credentials: 'same-origin',
        })
        const body = await response.json()
        if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
        setConfig(body.config)
        setForm((current) => ({ ...(current ?? {}), token: '' }))
        setMessage({ kind: 'ok', text: `已保存到 ${config?.file ?? '配置文件'}` })
      }

      async function probe() {
        const response = await fetch(`${API}/service/status`, { cache: 'no-store', credentials: 'same-origin' })
        const body = await response.json()
        if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
        setReach(body)
        setMessage(body.reachable
          ? { kind: 'ok', text: `服务可达：HTTP ${body.status} · ${body.ms} ms` }
          : { kind: 'error', text: `连不上：${body.error ?? '未知原因'}` })
      }

      async function transcribeTest() {
        const result = await engine.record({
          seconds: prefs.seconds || 5,
          silenceMs: prefs.silenceMs,
          threshold: prefs.threshold,
          gain: engine.state.gain,
        })
        if (result.silent) {
          setTranscript('')
          setMessage({ kind: 'info', text: '这段几乎全是静音，没有送去转写' })
          return
        }
        const response = await fetch(`${API}/service/transcribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audioBase64: result.audioBase64,
            filename: 'service-test.wav',
            mime: 'audio/wav',
            durationMs: result.durationMs,
            language: form && form.language ? form.language : undefined,
          }),
          cache: 'no-store',
          credentials: 'same-origin',
        })
        const body = await response.json()
        if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
        setTranscript(body.text ?? '')
        setMessage({ kind: 'ok', text: `转写完成：${body.provider ?? '?'}${body.model ? ` · ${body.model}` : ''} · ${body.ms ?? 0} ms` })
      }

      if (error) {
        return h('div', { style: S.stack },
          h('div', { style: S.card },
            h('div', { style: S.head }, h('span', { style: S.title }, '语音识别服务')),
            h('div', { style: S.msg('error') }, `读取配置失败：${error}`),
            h('div', { style: S.row }, h('button', { type: 'button', style: S.btn, onClick: () => guard('reload', load) }, '重试'))))
      }

      if (!config || !form) {
        return h('div', { style: S.stack },
          h('div', { style: S.card }, h('div', { style: S.head }, h('span', { style: S.title }, '语音识别服务')), h('div', { style: S.note }, '读取配置…')))
      }

      const providers = Array.isArray(config.providers) ? config.providers : []
      const current = providers.find((entry) => entry.id === form.provider) ?? providers[0]

      return h('div', { style: S.stack, 'data-dsh-listen': 'service' },

        // ---- provider
        h('div', { style: S.card },
          h('div', { style: S.head }, h('span', { style: S.title }, '语音识别服务')),
          h('div', { style: S.row },
            h('span', { style: S.label }, '服务'),
            h('select', {
              style: S.select,
              value: form.provider,
              'aria-label': '语音识别服务',
              onChange: (event) => {
                patch('provider', event.target.value)
              },
            }, providers.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label)))),
          current && current.description ? h('div', { style: S.note }, current.description) : null,
          h('div', { style: S.note }, '默认 OpenAI 兼容接口。换服务后，下面的面板、listen_* 工具与配置文件都跟着切换；改完记得点「保存设置」。')),

        // ---- local ws listener
        h('div', { style: S.card, 'data-dsh-listen': 'ws' },
          h('div', { style: S.head },
            h('span', { style: S.dot(ws ? (ws.running ? 'ok' : 'bad') : null) }),
            h('span', { style: S.title }, '本地 WS 监听'),
            h('span', { style: S.sub }, ws
              ? (ws.running ? (ws.url || `端口 ${ws.port}`) : '已停止')
              : '读取中…'),
            ws && ws.clients > 0 ? h('span', { style: S.sub }, `${ws.clients} 个生产者`) : null),
          h('div', { style: S.row },
            h('span', { style: S.label }, '端口'),
            h('input', {
              style: { ...S.input, flex: '0 0 110px' },
              type: 'number',
              min: 0,
              max: 65535,
              value: wsPort,
              onChange: (event) => {
                wsPortTouched.current = true
                setWsPort(event.target.value)
              },
            }),
            h('button', {
              type: 'button',
              style: wsBusy === 'start' ? { ...S.btnPrimary, ...S.btnDisabled } : S.btnPrimary,
              disabled: wsBusy === 'start',
              onClick: () => wsAction('start'),
            }, ws && ws.running ? '按此端口重启' : '启动'),
            h('button', {
              type: 'button',
              style: wsBusy === 'stop' ? { ...S.btn, ...S.btnDisabled } : S.btn,
              disabled: wsBusy === 'stop',
              onClick: () => wsAction('stop'),
            }, '停止'),
            h('button', {
              type: 'button',
              style: wsBusy === 'kick' ? { ...S.btn, ...S.btnDisabled } : S.btn,
              disabled: wsBusy === 'kick',
              onClick: () => wsAction('kick'),
            }, '断开生产者')),
          h('div', { style: S.grid },
            field('监听地址', ws && ws.running ? ws.url : '—'),
            field('同端口入口', `ws://127.0.0.1:<DSH 端口>${ws?.sameportPath ?? '/dsh-listen-api/ws'}`),
            field('累计收到', ws ? `${Math.round((ws.bytes ?? 0) / 1024)} KiB · ${ws.streams ?? 0} 段` : '—'),
            field('生产者', ws ? `${ws.clients ?? 0} 个` : '—')),
          ws && ws.last
            ? h('div', { style: S.note }, `最近中继转写：${String(ws.last.text ?? '').slice(0, 80)}`)
            : null,
          h('div', { style: S.note },
            '「输入设备」标签里的服务地址指到这里时：页面的麦克风把 16 kHz 单声道 s16le PCM 推过来，这里收齐后封成 WAV，'
            + '再按上面的识别服务转发到 HTTP 后端，转写结果沿同一条 WS 回给页面。'),
          ws && ws.error ? h('div', { style: S.msg('error') }, ws.error) : null),

        // ---- reachability
        h('div', { style: S.card },
          h('div', { style: S.head },
            h('span', { style: S.dot(reach ? (reach.reachable ? 'ok' : 'bad') : null) }),
            h('span', { style: S.title }, '服务可达'),
            h('span', { style: S.sub }, reach
              ? (reach.reachable ? `HTTP ${reach.status} · ${reach.ms} ms` : '连不上')
              : '还没探测'),
            h('button', {
              type: 'button',
              style: busy === 'probe' ? { ...S.btn, ...S.btnDisabled } : S.btn,
              disabled: busy === 'probe',
              onClick: () => guard('probe', probe),
            }, '探测')),
          h('div', { style: S.grid },
            field('地址', config.endpoint ? config.endpoint.url : '—'),
            field('模型', config.endpoint ? config.endpoint.model || '（服务默认）' : '—'),
            field('鉴权', config.endpoint && config.endpoint.auth === 'bearer' ? 'Bearer' : '无'),
            field('语言', config.language || '自动')),
          h('div', { style: S.mono }, config.file)),

        // ---- settings
        h('div', { style: S.card },
          h('div', { style: S.head }, h('span', { style: S.title }, '连接设置')),
          h('div', { style: S.row },
            h('span', { style: S.label }, 'baseUrl'),
            h('input', {
              style: S.input,
              value: form.baseUrl,
              placeholder: 'http://127.0.0.1:8080',
              onChange: (event) => patch('baseUrl', event.target.value),
            })),
          h('div', { style: S.row },
            h('span', { style: S.label }, '接口路径'),
            h('input', {
              style: S.input,
              value: form.path,
              placeholder: current ? current.defaultPath || '（由服务决定）' : '',
              onChange: (event) => patch('path', event.target.value),
            })),
          h('div', { style: S.row },
            h('span', { style: S.label }, '模型'),
            h('input', {
              style: S.input,
              value: form.model,
              placeholder: current ? current.defaultModel || '（不发送）' : '',
              onChange: (event) => patch('model', event.target.value),
            })),
          h('div', { style: S.row },
            h('span', { style: S.label }, 'Bearer Token'),
            h('input', {
              style: S.input,
              type: 'password',
              value: form.token,
              placeholder: config.hasToken ? '已设置（留空则不改）' : '没有',
              onChange: (event) => patch('token', event.target.value),
            })),
          h('div', { style: S.row },
            h('span', { style: S.label }, '语言'),
            h('input', {
              style: { ...S.input, flex: '0 0 120px' },
              value: form.language,
              placeholder: 'zh / en / 空',
              onChange: (event) => patch('language', event.target.value),
            }),
            h('span', { style: S.label }, '超时'),
            h('input', {
              style: { ...S.input, flex: '0 0 110px' },
              type: 'number',
              min: 1000,
              max: 900000,
              step: 1000,
              value: form.timeoutMs,
              onChange: (event) => patch('timeoutMs', Number(event.target.value) || 60000),
            }),
            h('span', { style: S.label }, 'ms'),
            h('span', { style: S.label }, '返回'),
            h('select', {
              style: { ...S.select, flex: '0 0 130px' },
              value: form.responseFormat,
              onChange: (event) => patch('responseFormat', event.target.value),
            }, ['json', 'text', 'verbose_json'].map((value) => h('option', { key: value, value }, value)))),
          h('div', { style: S.row },
            h('span', { style: S.label }, '提示词'),
            h('input', {
              style: S.input,
              value: form.prompt,
              placeholder: '人名、术语、期望的写法',
              onChange: (event) => patch('prompt', event.target.value),
            })),
          h('div', { style: S.row },
            h('label', { style: { ...S.label, display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', {
                type: 'checkbox',
                checked: form.archive === true,
                onChange: (event) => patch('archive', event.target.checked),
              }),
              '把转写文本归档到'),
            h('span', { style: S.mono }, config.outputDir)),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              style: busy === 'save' ? { ...S.btnPrimary, ...S.btnDisabled } : S.btnPrimary,
              disabled: busy === 'save',
              onClick: () => guard('save', save),
            }, '保存设置'),
            h('button', {
              type: 'button',
              style: S.btn,
              onClick: () => guard('reload', async () => {
                const fresh = await load()
                if (fresh) setForm(null)
              }),
            }, '重新读取'))),

        // ---- test transcription
        h('div', { style: S.card },
          h('div', { style: S.head },
            h('span', { style: S.title }, '试转写'),
            h('span', { style: S.sub }, '录一段话，走完整条链路')),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              style: busy === 'transcribe' ? { ...S.btnPrimary, ...S.btnDisabled } : S.btnPrimary,
              disabled: busy === 'transcribe',
              onClick: () => guard('transcribe', transcribeTest),
            }, busy === 'transcribe' ? '录音并转写…' : `录 ${prefs.seconds || 5} 秒并转写`)),
          transcript ? h('textarea', { style: S.area, readOnly: true, value: transcript }) : null,
          message ? h('div', { style: S.msg(message.kind) }, message.text) : null),

        // ---- notes
        h('div', { style: S.card },
          h('div', { style: S.head }, h('span', { style: S.title }, '说明')),
          h('div', { style: S.note }, 'agent 侧工具：listen_devices、listen_select_device、listen_level、listen_record、listen_hear、listen_transcribe、listen_stop、listen_status、listen_config。'),
          h('div', { style: S.note }, '录音固定在页面里采集并重采样成 16 kHz 单声道 WAV；Host 只负责落盘与调用识别服务。配置文件是唯一真源，面板和 agent 改的是同一份。')))
    }

    /** The settings section: a tab for the input device, a tab for the service. */
    function AudioPanel() {
      const [tab, setTab] = React.useState('device')
      const tabs = [
        { id: 'device', label: '输入设备' },
        { id: 'service', label: '服务' },
      ]
      return h('div', { style: S.root, 'data-dsh-listen': 'section' },
        h('div', { style: S.tabs, role: 'tablist' },
          tabs.map((entry) => h('button', {
            key: entry.id,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === entry.id ? 'true' : 'false',
            style: tab === entry.id ? { ...S.tab, ...S.tabActive } : S.tab,
            onClick: () => setTab(entry.id),
          }, entry.label))),
        tab === 'device' ? h(DevicePanel) : h(ServicePanel))
    }

    // ------------------------------------------------------------ wiring

    function apply(ctx) {
      const disposers = []

      // The agent may call a tool before Settings is ever opened, and a live
      // plugin toggle re-evaluates this module: both paths converge here.
      ensureBridge()

      const slots = ctx.slots || (typeof ctx.get === 'function' ? ctx.get('slots') : undefined)
      if (slots && typeof slots.inject === 'function') {
        slots.inject('settings.section', () => slots.register({
          name: 'settings.section',
          id: 'listen',
          order: 29,
          label: () => '音频输入',
        }, AudioPanel))
      }

      const cleanup = () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            // A listener the page already dropped needs no cleanup.
          }
        }
      }
      if (typeof ctx.effect === 'function') ctx.effect(() => cleanup)
    }

    exports.inject = ['slots']
    exports.apply = apply
    exports.AudioPanel = AudioPanel
    exports.DevicePanel = DevicePanel
    exports.ServicePanel = ServicePanel
    exports.engine = engine
    return module.exports
  },
})
