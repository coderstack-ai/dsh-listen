// dsh-listen — the model-facing tools.
//
// Each factory returns one registry-ready definition: JSON Schema parameters (the
// supported subset), a declared output schema, a pure render for the transcript,
// and an execute body that queues one command for the open page. Nothing imports a
// DSH package, so the plugin loads from a linked directory.

import { PAGE_HINT, pageFacts } from './record.mjs'

const text = (value) => [{ type: 'text', text: value }]

/** Outputs are documented properties rather than a closed object: the tools differ per action. */
const OUTPUT = {
  type: 'object',
  properties: {},
  additionalProperties: true,
}

/** Tool results are canonical JSON: `undefined` members are dropped, not sent. */
function compact(value) {
  if (Array.isArray(value)) return value.map((entry) => compact(entry))
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      out[key] = compact(entry)
    }
    return out
  }
  return value
}

function renderDevices(facts) {
  if (!facts.connected) return text(`未连接网页端。${PAGE_HINT}`)
  if (facts.permission === 'denied') {
    return text('麦克风权限被拒绝：请在打开 DSH 的那个页面/窗口中允许麦克风，然后重试。')
  }
  const lines = [`输入设备 ${facts.devices.length} 个 · 当前：${facts.selectedLabel ?? facts.selected ?? '系统默认麦克风'}`]
  const placeholderOnly = facts.devices.length > 0 && facts.devices.every((device) => device.placeholder === true)
  for (const device of facts.devices) {
    const marks = []
    if (device.deviceId === facts.selected) marks.push('已选')
    if (device.deviceId === 'default') marks.push('系统默认')
    if (device.virtual) marks.push('虚拟设备')
    lines.push(`- ${device.label || device.deviceId}${marks.length ? `  · ${marks.join(' · ')}` : ''}`)
  }
  if (placeholderOnly) {
    lines.push('设备名还没枚举出来（Windows 有时只暴露一个默认端点）：录音仍然会走系统默认输入，先请求一次麦克风权限通常就能看到真实设备。')
  }
  if (facts.permission === 'prompt') lines.push('还没有授权：第一次录音时要在页面里点允许，或先点「请求麦克风权限」。')
  return text(lines.join('\n'))
}

function renderLevel(facts) {
  if (!facts.connected) return text(`未连接网页端。${PAGE_HINT}`)
  const level = facts.level ?? {}
  if (level.dbfs === null || level.dbfs === undefined) return text('电平未知：页面还没有采样过输入。')
  return text(`${facts.selectedLabel ?? '当前麦克风'} · ${level.dbfs.toFixed(1)} dBFS（峰值 ${(level.peakDbfs ?? -100).toFixed(1)}）· ${level.silent ? '安静' : '有声音'}`)
}

function renderRecord(value) {
  if (value.ok === false) return text(`录音失败：${value.error ?? '未知原因'}${value.hint ? ` ${value.hint}` : ''}`)
  const parts = [`录音 ${((value.durationMs ?? 0) / 1000).toFixed(1)} 秒 · ${Math.round((value.bytes ?? 0) / 1024)} KiB`]
  if (value.rmsDbfs !== null && value.rmsDbfs !== undefined) parts.push(`${Number(value.rmsDbfs).toFixed(1)} dBFS`)
  if (value.silent) parts.push('几乎全是静音')
  parts.push(value.path ?? '')
  return text(parts.filter(Boolean).join(' · '))
}

function renderHear(value) {
  if (value.ok === false) return text(`没听到：${value.error ?? '未知原因'}${value.hint ? ` ${value.hint}` : ''}`)
  if (value.silent && !value.text) {
    return text(`这段时间没有说话声（${((value.durationMs ?? 0) / 1000).toFixed(1)} 秒，${Number(value.rmsDbfs ?? -100).toFixed(1)} dBFS）。录音留在 ${value.path ?? '（未保存）'}。`)
  }
  const via = value.via === 'ws' ? 'WS 中继' : 'Host'
  const head = `转写（${via} · ${value.provider ?? '?'}${value.model ? ` · ${value.model}` : ''}，${((value.durationMs ?? 0) / 1000).toFixed(1)} 秒语音）`
  return text(`${head}：\n${value.text ?? ''}${value.path ? `\n\n录音：${value.path}` : ''}`)
}

/**
 * @param config resolved plugin config
 * @param recorder `record` / `stop` from record.mjs
 * @param deps `bridge`, `asr` (the speech-to-text half; null when the row disabled it)
 */
export function createTools(config, recorder, deps = {}) {
  const { bridge, asr, relay, wsServer } = deps

  /** Queue one command, and turn "the page never answered" into a readable result. */
  async function ask(op, payload, settings = {}) {
    const snapshot = bridge.snapshot()
    if (!snapshot.connected) return { ok: false, ...pageFacts(snapshot) }
    const answer = await bridge.call(op, payload, settings)
    const after = bridge.snapshot()
    if (answer.ok === false && answer.timedOut && after.state?.capturing?.active) {
      const capturing = after.state.capturing
      answer.error = `${answer.error}（页面当时正在采集 ${Math.round((capturing.ms ?? 0) / 1000)} 秒）`
    }
    return { ...answer, ...pageFacts(after), ok: answer.ok !== false }
  }

  const devicesTool = {
    name: 'listen_devices',
    description:
      'List the input devices (microphones) the open DSH page can capture from, which one is selected, and whether '
      + 'microphone permission has been granted. Device names only appear after permission is granted, so call this '
      + 'first and call listen_select_device before recording when the default is not the one you want.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: { type: 'boolean', description: 'Ask the page to re-enumerate devices (default true).' },
      },
    },
    output: { schema: OUTPUT, render: (_args, value) => renderDevices(value) },
    async execute(args = {}, exec) {
      const result = args.refresh === false
        ? { ok: true, ...pageFacts(bridge.snapshot()) }
        : await ask('refresh', {}, { signal: exec?.signal })
      return compact({
        ...pageFacts(bridge.snapshot()),
        ok: result.ok !== false,
        error: result.error,
      })
    },
  }

  const selectTool = {
    name: 'listen_select_device',
    description:
      'Choose the microphone for capture. `device` matches a deviceId exactly, or a label substring '
      + 'case-insensitively, or "default" for the system default input. The choice is remembered by the page.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        device: { type: 'string', description: 'deviceId, a label substring, or "default".' },
      },
      required: ['device'],
    },
    output: { schema: OUTPUT, render: (_args, value) => renderDevices(value) },
    async execute(args = {}, exec) {
      const device = String(args.device ?? '').trim()
      if (!device) throw new Error('device 不能为空')
      const result = await ask('select', { device }, { signal: exec?.signal })
      if (result.ok === false && result.error) throw new Error(result.error)
      return compact({ ...pageFacts(bridge.snapshot()), ok: true })
    },
  }

  const levelTool = {
    name: 'listen_level',
    description:
      'Read the input level of the selected microphone: dBFS RMS and peak over a short window. Use it to check '
      + 'that the microphone is really picking something up before a long recording, or to wait for silence.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        seconds: { type: 'number', description: 'Sampling window in seconds (default 0.8, max 8).' },
        device: { type: 'string', description: 'Optional deviceId or label substring to sample instead of the selected one.' },
      },
    },
    output: { schema: OUTPUT, render: (_args, value) => renderLevel(value) },
    async execute(args = {}, exec) {
      const seconds = Math.min(8, Math.max(0.2, Number(args.seconds) || 0.8))
      const result = await ask('level', {
        seconds,
        device: args.device === undefined ? undefined : String(args.device),
      }, { signal: exec?.signal, timeoutMs: Math.round(seconds * 1000) + 12_000 })
      const facts = pageFacts(bridge.snapshot())
      return compact({
        ...facts,
        ok: result.ok !== false,
        level: result.level ?? facts.level,
        error: result.error,
      })
    },
  }

  const recordTool = {
    name: 'listen_record',
    description:
      'Record the microphone for a while and save a 16 kHz mono WAV on this computer. Stops early after '
      + '`silenceMs` of trailing silence (0 disables that). Reports the path, duration and level; it does not '
      + 'transcribe — use listen_hear for speech, or listen_transcribe on the saved file later.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        seconds: { type: 'number', description: `Longest capture in seconds (default 5, max ${config.maxSeconds}).` },
        silenceMs: { type: 'number', description: `Stop after this much trailing silence in ms (default ${config.silenceMs}, 0 = never).` },
        threshold: { type: 'number', description: `Silence floor in dBFS (default ${config.silenceThreshold}).` },
        gain: { type: 'number', description: `Software gain 0.1..8 before the WAV is written (default ${config.defaultGain}).` },
        device: { type: 'string', description: 'Optional deviceId or label substring for this capture only.' },
      },
    },
    output: { schema: OUTPUT, render: (_args, value) => renderRecord(value) },
    async execute(args = {}, exec) {
      const result = await recorder.record({
        seconds: args.seconds,
        silenceMs: args.silenceMs,
        threshold: args.threshold,
        gain: args.gain,
        device: args.device,
      }, { signal: exec?.signal, label: 'listen' })
      return compact(result)
    },
  }

  const hearTool = {
    name: 'listen_hear',
    description:
      'Hear what is being said: record the microphone, then transcribe the recording with the configured speech-to-'
      + 'text service in one call, and return the text. This is the tool to use when a person says something and you '
      + 'should act on it. Silence is detected and reported without a pointless transcription; the WAV is kept '
      + 'either way.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        seconds: { type: 'number', description: `Longest capture in seconds (default 6, max ${config.maxSeconds}).` },
        silenceMs: { type: 'number', description: `Stop after this much trailing silence in ms (default ${config.silenceMs}, 0 = never).` },
        threshold: { type: 'number', description: `Silence floor in dBFS (default ${config.silenceThreshold}).` },
        gain: { type: 'number', description: `Software gain 0.1..8 (default ${config.defaultGain}).` },
        device: { type: 'string', description: 'Optional deviceId or label substring for this capture only.' },
        language: { type: 'string', description: 'Language hint such as "zh" or "en"; empty lets the service detect it.' },
        prompt: { type: 'string', description: 'Optional decoding hint: names, jargon, expected wording.' },
        model: { type: 'string', description: 'Optional model id override for this call.' },
      },
    },
    output: { schema: OUTPUT, render: (_args, value) => renderHear(value) },
    async execute(args = {}, exec) {
      if (!asr) throw new Error('转写服务没有挂载：这个组合的插件配置关闭了 asr')
      const recorded = await recorder.record({
        seconds: Math.min(Number(args.seconds) || 6, config.maxSeconds),
        silenceMs: args.silenceMs,
        threshold: args.threshold,
        gain: args.gain,
        device: args.device,
        // Ask the page to wait for the WebSocket relay's transcript, so a working
        // relay means one HTTP call instead of two.
        transcribe: true,
      }, { signal: exec?.signal, label: 'hear' })
      if (recorded.ok === false) return compact(recorded)
      const base = {
        path: recorded.path,
        durationMs: recorded.durationMs,
        rmsDbfs: recorded.rmsDbfs,
        peakDbfs: recorded.peakDbfs,
        silent: recorded.silent,
        device: recorded.device,
        bytes: recorded.bytes,
        stream: recorded.stream ?? null,
      }
      if (recorded.silent) {
        return compact({ ...base, ok: true, text: '', skipped: true, provider: null, error: undefined })
      }
      // The relay (PCM over WebSocket, then HTTP) already answered.
      if (recorded.streamTranscript) {
        return compact({
          ...base,
          ok: true,
          text: recorded.streamTranscript,
          provider: recorded.stream?.provider ?? 'relay',
          model: recorded.stream?.model ?? null,
          via: 'ws',
          serviceMs: recorded.stream?.serviceMs ?? null,
          archived: null,
        })
      }
      try {
        const heard = await asr.transcribeFile(recorded.path, {
          language: args.language,
          prompt: args.prompt,
          model: args.model,
          durationMs: recorded.durationMs,
          signal: exec?.signal,
        })
        return compact({ ...base, ok: true, via: 'http', ...heard })
      } catch (error) {
        return compact({
          ...base,
          ok: false,
          error: error && error.message ? error.message : String(error),
          hint: '录音已经保存，可以先修好「服务」标签里的地址，再用 listen_transcribe { path } 重试。',
        })
      }
    },
  }

  const transcribeTool = {
    name: 'listen_transcribe',
    description:
      'Transcribe an audio file already on this computer with the configured speech-to-text service. Accepts the WAV '
      + 'that listen_record produced, or any other audio file the endpoint understands. Use it to retry a '
      + 'transcription without recording again, or to transcribe a file somebody handed you.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Path to an audio file on this computer; a recording path from listen_record works.' },
        language: { type: 'string', description: 'Language hint such as "zh" or "en"; empty uses the saved setting.' },
        prompt: { type: 'string', description: 'Optional decoding hint: names, jargon, expected wording.' },
        model: { type: 'string', description: 'Optional model id override for this call.' },
      },
      required: ['path'],
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => text(value.ok === false
        ? `转写失败：${value.error ?? '未知原因'}`
        : `转写（${value.provider ?? '?'}${value.model ? ` · ${value.model}` : ''}）：\n${value.text ?? ''}`),
    },
    async execute(args = {}, exec) {
      if (!asr) throw new Error('转写服务没有挂载：这个组合的插件配置关闭了 asr')
      const raw = String(args.path ?? '').trim()
      if (!raw) throw new Error('path 不能为空')
      try {
        const heard = await asr.transcribeFile(raw, {
          language: args.language,
          prompt: args.prompt,
          model: args.model,
          signal: exec?.signal,
        })
        return compact({ ok: true, ...heard })
      } catch (error) {
        return compact({ ok: false, path: raw, error: error && error.message ? error.message : String(error) })
      }
    },
  }

  const stopTool = {
    name: 'listen_stop',
    description: 'Stop a recording that is still running and release the microphone. Does nothing when nothing is capturing.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: { schema: OUTPUT, render: (_args, value) => text(value.ok ? (value.stopped ? '已停止采集' : '当时没有在采集') : `停止失败：${value.error ?? '未知原因'}`) },
    async execute(_args = {}, exec) {
      return compact(await recorder.stop({ signal: exec?.signal }))
    },
  }

  const statusTool = {
    name: 'listen_status',
    description:
      'Report the page bridge, the selected microphone, the microphone permission, the last capture and the '
      + 'speech-to-text settings, without recording anything. Cheap: it reads the last state the page reported.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: OUTPUT,
      render: (_args, value) => {
        if (!value.connected) return text(`未连接网页端。${PAGE_HINT}`)
        const lines = [
          `麦克风：${value.selectedLabel ?? '系统默认'} · 权限 ${value.permission ?? '未知'} · ${value.capturing?.active ? '采集中' : '空闲'}`,
          `输入设备 ${value.devices.length} 个`,
        ]
        if (value.last) lines.push(`上一次录音：${value.last.path ?? '（未保存）'} · ${((value.last.durationMs ?? 0) / 1000).toFixed(1)} 秒`)
        if (value.ws) {
          const listener = value.ws.listener ?? null
          lines.push(listener === null
            ? 'WS 中继：不可用（这个组合没有 webServer）'
            : `WS 中继：${listener.running ? listener.url : '监听已停止'} · ${value.ws.clients ?? 0} 个生产者 · 累计 ${value.ws.totalBytes ?? 0} 字节`)
          if (value.ws.last) lines.push(`最近中继转写：${String(value.ws.last.text ?? '').slice(0, 60)}`)
        }
        if (value.service) {
          lines.push(value.service.enabled
            ? `转写：${value.service.label} · ${value.service.url ?? value.service.baseUrl}${value.service.model ? ` · ${value.service.model}` : ''}`
            : '转写：已关闭')
        }
        return text(lines.join('\n'))
      },
    },
    async execute() {
      const snapshot = bridge.snapshot()
      const facts = pageFacts(snapshot)
      let service = null
      if (asr) {
        const described = asr.describe()
        service = {
          enabled: described.provider !== 'none',
          provider: described.provider,
          label: described.endpoint?.label ?? described.provider,
          baseUrl: described.baseUrl,
          url: described.endpoint?.url ?? null,
          model: described.endpoint?.model || null,
          language: described.language || null,
          file: described.file,
          outputDir: described.outputDir,
        }
      }
      return compact({
        ...facts,
        pageSeenMsAgo: snapshot.pageSeenMsAgo,
        lastPollMsAgo: snapshot.lastPollMsAgo,
        queuedCommands: snapshot.queuedCommands,
        outputDir: recorder.audioDir(),
        maxSeconds: config.maxSeconds,
        service,
        ws: relay
          ? { ...relay.info(), listener: wsServer ? wsServer.status() : null, path: config.wsPath }
          : null,
      })
    },
  }

  const wsTool = {
    name: 'listen_ws',
    description:
      'Control the WebSocket transcript relay. Producers stream signed 16-bit little-endian PCM into a WebSocket, and '
      + 'the relay wraps it in a WAV and posts it to the configured speech-to-text endpoint, sending the text back on '
      + 'the same socket. The listener runs on its own port (Settings → 音频输入 → 服务 starts and stops it); the DSH '
      + 'port also serves a fixed path. action=info reports the listener, its port, the fixed same-port path and the '
      + 'connected producers; action=start (optional port) starts or moves the listener; action=stop shuts it down and '
      + 'drops every producer; action=kick drops producers but keeps the listener.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['info', 'start', 'stop', 'kick'], description: 'What to do with the WebSocket relay.' },
        port: { type: 'integer', description: 'action=start: TCP port to listen on (1..65535, 0 for an OS-assigned port). The choice is remembered.' },
      },
      required: ['action'],
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => {
        const listener = value.listener ?? null
        const lines = []
        if (value.started !== undefined) lines.push(`已启动 WebSocket 监听：${listener?.url ?? ''}`)
        if (value.listenerStopped === true) lines.push('已停止 WebSocket 监听')
        if (value.kicked !== undefined) lines.push(`已断开 ${value.kicked} 个生产者`)
        lines.push(listener === null
          ? '独立监听：不可用（这个组合没有 webServer）'
          : `独立监听：${listener.running ? listener.url : '已停止'}${listener.running ? ` · ${value.clients ?? 0} 个生产者` : ''}${listener.error ? ` · ${listener.error}` : ''}`)
        lines.push(`同端口入口：ws://127.0.0.1:<DSH 端口>${value.sameportPath ?? '/dsh-listen-api/ws'}`)
        if (value.totalBytes !== undefined) {
          lines.push(`累计收到 ${Math.round((value.totalBytes ?? 0) / 1024)} KiB · ${value.totalStreams ?? 0} 段`)
        }
        if (value.last) lines.push(`最近中继转写：${String(value.last.text ?? '').slice(0, 80)}`)
        lines.push('协议：文本 {"type":"start","sampleRate":16000,"channels":1,"transcribe":true}；二进制帧 = s16le PCM；{"type":"end"} 收尾并回 transcript。')
        for (const client of value.detail ?? []) {
          lines.push(`- ${client.id} ${client.remote} · ${client.sampleRate} Hz/${client.channels}ch · ${client.bytes} 字节`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args = {}) {
      if (!relay) throw new Error('WebSocket 中继不可用')
      const action = String(args.action ?? '')
      const snapshot = () => ({ ...relay.info(), listener: wsServer ? wsServer.status() : null, sameportPath: config.wsPath })
      if (action === 'info') return compact({ ok: true, ...snapshot() })
      if (action === 'start') {
        if (!wsServer) throw new Error('独立 WebSocket 监听不可用')
        const port = args.port === undefined || args.port === null ? undefined : Number(args.port)
        const started = await wsServer.start(port)
        return compact({ ok: true, started: true, ...snapshot(), listener: started })
      }
      if (action === 'stop') {
        if (!wsServer) throw new Error('独立 WebSocket 监听不可用')
        const closed = relay.stopAll()
        const stopped = wsServer.stop()
        return compact({ ok: true, listenerStopped: true, stopped: closed.stopped, ...snapshot(), listener: stopped })
      }
      if (action === 'kick') {
        const closed = relay.stopAll()
        return compact({ ok: true, kicked: closed.stopped, ...snapshot() })
      }
      throw new Error(`action 必须是 info、start、stop 或 kick，收到 "${action}"`)
    },
  }

  const configTool = {
    name: 'listen_config',
    description:
      'Read or change the speech-to-text settings of the 「服务」 tab: provider (openai | whispercpp | none), baseUrl, '
      + 'path, token, model, language, prompt, responseFormat, timeoutMs, outputDir, archive. The file is the single '
      + 'source of truth, so a change is live on the next call. Read the current values with action "get" first.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: 'get reads the settings, set writes the fields you pass.' },
        fields: {
          type: 'object',
          description: 'For action=set: the fields to write, e.g. {"baseUrl":"http://127.0.0.1:8080","language":"zh"}. Passing null resets a field to its default.',
          additionalProperties: true,
          properties: {
            provider: { type: 'string' },
            baseUrl: { type: 'string' },
            path: { type: 'string' },
            token: { type: 'string' },
            model: { type: 'string' },
            language: { type: 'string' },
            prompt: { type: 'string' },
            responseFormat: { type: 'string' },
            timeoutMs: { type: 'number' },
            outputDir: { type: 'string' },
            archive: { type: 'boolean' },
            wsUrl: { type: 'string' },
            streamWs: { type: 'boolean' },
          },
        },
      },
      required: ['action'],
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => {
        const config = value.config ?? value
        const lines = [
          `转写服务：${config.provider ?? '?'} · ${config.baseUrl ?? ''}${config.path || config.endpoint?.path || ''}`,
          `模型：${config.model || config.endpoint?.model || '（服务默认）'} · 语言：${config.language || '自动'} · 超时：${config.timeoutMs ?? '?'} ms`,
          `鉴权：${config.hasToken || config.token === '***' ? 'Bearer（已设置）' : '无'} · 归档：${config.archive ? config.outputDir : '关闭'}`,
          `WS 推流：${config.streamWs === false ? '关闭' : (config.wsUrl || '（未设置）')}`,
          `配置文件：${config.file ?? ''}`,
        ]
        if (value.applied && Object.keys(value.applied).length > 0) {
          lines.unshift(`已写入：${Object.keys(value.applied).join(', ')}`)
        }
        if (value.ignored && value.ignored.length > 0) lines.push(`忽略的字段：${value.ignored.join(', ')}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args = {}) {
      if (!asr) throw new Error('转写服务没有挂载：这个组合的插件配置关闭了 asr')
      const action = String(args.action ?? '')
      if (action === 'get') {
        return compact({ ok: true, ...asr.describe() })
      }
      if (action === 'set') {
        if (!args.fields || typeof args.fields !== 'object') throw new Error('action=set 需要 fields 对象')
        const result = asr.write(args.fields)
        return compact({
          ok: true,
          applied: result.applied,
          ignored: result.ignored,
          config: { ...asr.describe(), applied: undefined },
        })
      }
      throw new Error(`action 必须是 get 或 set，收到 "${action}"`)
    },
  }

  return [
    devicesTool, selectTool, levelTool, recordTool, hearTool, transcribeTool,
    stopTool, statusTool, wsTool, configTool,
  ]
}
