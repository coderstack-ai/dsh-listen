# dsh-listen · 音频输入 + 语音转文字

让 agent 听见这台电脑：用打开网页的麦克风录音、看输入电平、把语音转成文字；采到的音频还能以 PCM 实时推给 WebSocket 转写服务，本地也有一个 WS 监听把 PCM 收下来、转给 HTTP 识别后端。

设置 → **音频输入** 分两个标签：

| 标签 | 内容 |
|---|---|
| **输入设备** | 麦克风选择、权限、输入电平（实时条 + dBFS）、试录（回放 / 下载 / 转写）、**音频转文本 WS 服务地址**（采集时把 PCM 推过去）、采集参数（增益、静音截断、静音阈值） |
| **服务** | 语音识别（OpenAI 兼容 / whisper.cpp / 关闭）、服务可达探测、连接设置、试转写；**本地 WS 监听端口**（启停、生产者、累计字节、最近中继转写） |

- **输入工具**：`listen_devices`、`listen_select_device`、`listen_level`、`listen_record`、`listen_stop`、`listen_status`。
- **转写工具**：`listen_hear`（录一段 + 转写）、`listen_transcribe`（转写已有文件）、`listen_config`（读写识别服务与 WS 地址）。
- **中继工具**：`listen_ws`（info / start / stop / kick）。

## 它是怎么工作的

麦克风只存在于网页页面里（`getUserMedia`、设备枚举、权限都在渲染进程），Host 进程没有麦克风。所以这个插件分成两半，中间有一条 WS 通道：

```
页面（麦克风） ──PCM(s16le)──▶ WS 地址（可配）
                                     │
                     ┌───────────────┴───────────────┐
                     │                               │
              本地中继（本插件）                 外部流式识别服务
                     │ 封成 WAV
                     ▼
              HTTP 识别后端（OpenAI 兼容 / whisper.cpp）
                     │
                     └──text──▶ 同一个 WS 回给页面 / listen_hear
```

| 半边 | 文件 | 职责 |
|---|---|---|
| Host | `lib/index.mjs`、`lib/bridge.mjs`、`lib/api.mjs`、`lib/record.mjs`、`lib/wav.mjs`、`lib/tools.mjs` | 注册 10 个工具；在回环地址上开 `/dsh-listen-api` 前缀；把页面回传的 WAV 落盘；挂 WS 中继与独立监听 |
| Host · WS | `lib/ws.mjs`、`lib/relay.mjs`、`lib/ws-server.mjs` | 手写 RFC 6455（握手、分帧、ping/pong、半关闭收尾）；中继按连接缓存 PCM、封 WAV、调识别服务、回文本；独立监听带端口记忆（`<state>/ws.json`） |
| Host · 服务 | `lib/asr/config.mjs`、`lib/asr/transcribe.mjs`、`lib/asr/service.mjs` | 配置读写（唯一真源）、两种请求形状（OpenAI 兼容 multipart / whisper.cpp `/inference`）、可达性探测、可选归档 |
| Client | `lib/client.js` | 采集引擎（长轮询取命令、`getUserMedia`、ScriptProcessor 采集、有状态重采样到 16 kHz）、实时 WS 推流、设置分区的两个标签 |

一次录音的完整链路：

1. agent 调 `listen_record` / `listen_hear`，Host 把一条 `record` 命令放进队列；
2. 打开的网页长轮询拿到命令，用 `getUserMedia` 打开麦克风，`ScriptProcessor` 收 float 采样；
3. 同时（若「音频转文本 WS」开着）把每块采样重采样成 16 kHz 单声道 s16le，实时推到配置的 WS 地址；
4. 到点（或检测到 `silenceMs` 的尾部静音）收尾：算 dBFS、按增益缩放、重采样、编码成 WAV；
5. 页面把 WAV 以 base64 回报，Host 写到 `<state>/audio/listen-*.wav`；
6. 转写：地址指向本地中继时，中继收齐 PCM、封 WAV、调 HTTP 后端，text 沿同一条 WS 回给页面，页面把它带在录音结果里（`listen_hear` 直接用，不再发第二次 HTTP）；指向外部服务时只负责推流，Host 仍按 `service` 配置自己转写。

## WS 协议（中继侧）

| 方向 | 帧 | 含义 |
|---|---|---|
| 生产者 → 中继 | 文本 `{"type":"start","sampleRate":16000,"channels":1,"transcribe":true,"language":"zh"}` | 开始一段流；`transcribe:false` 只收不转 |
| 生产者 → 中继 | 二进制 | s16le PCM，按到达顺序追加 |
| 生产者 → 中继 | 文本 `{"type":"end"}` | 收尾：封 WAV、转发 HTTP、回文本 |
| 生产者 → 中继 | 文本 `{"type":"status"}` / `{"type":"ping"}` | 查计数器 / 心跳 |
| 中继 → 生产者 | `ready` `started` `ack` | 握手、参数确认、每约 1 秒一次字节计数 |
| 中继 → 生产者 | `{"type":"transcript","text":"…","provider":"openai","model":"whisper-1","serviceMs":812}` | 转写结果 |
| 中继 → 生产者 | `{"type":"relayed",…}` / `{"type":"empty",…}` / `{"type":"error",…}` | 只中继 / 太短 / 出错 |

最小的生产者见 `.probe/ws-sender.mjs`（Node，无依赖）：握手 + 掩码帧 + 正弦 PCM。

## 用法

```
listen_status                                     # 页面、麦克风、权限、上一次录音、WS 中继、转写设置
listen_devices                                    # 有哪些输入设备
listen_select_device { device: "麦克风" }
listen_level { seconds: 1 }

listen_record { seconds: 8 }                      # 录 8 秒，落盘，回路径与电平（不转写）
listen_record { seconds: 30, silenceMs: 1200 }    # 说完了自动收尾
listen_hear { seconds: 8, language: "zh" }        # 录 + 转写，直接拿文字

listen_transcribe { path: "…/listen-….wav" }
listen_ws { action: "info" }                      # 监听地址、协议、生产者
listen_ws { action: "start", port: 8766 }
listen_config { action: "set", fields: { wsUrl: "ws://127.0.0.1:8766/", streamWs: true } }
```

静音检测：整段 RMS 低于 `threshold`（默认 -45 dBFS）就标记 `silent`，`listen_hear` 不再白跑一次转写，录音仍然保留。

## 「服务」标签

| 服务 | 端点 | 说明 |
|---|---|---|
| **OpenAI 兼容** | `POST <baseUrl><path>`，默认 `/v1/audio/transcriptions` | faster-whisper-server、whisper.cpp 的 OpenAI 兼容模式、SiliconFlow、OpenAI；multipart 上传 WAV，回 `{"text": "..."}` 或纯文本 |
| **whisper.cpp 服务** | `POST <baseUrl><path>`，默认 `/inference` | whisper.cpp 自带 server 示例 |
| **关闭转写** | — | 只录音；转写工具会报告服务未启用 |

配置项：`provider`、`baseUrl`、`path`、`token`、`model`、`language`、`prompt`、`responseFormat`、`timeoutMs`、`outputDir`、`archive`，以及推流用的 `wsUrl`、`streamWs`。

配置文件在 `<home>/.dsh/dsh-listen/config.json`，面板和 agent 改的是同一份；`token` 只在 Host 侧存在，面板读回来是 `***`。WS 监听端口单独记在 `<state>/ws.json`（换端口后重启仍记得）。环境变量：`DSH_LISTEN_HOME`（目录）、`DSH_LISTEN_CFG`（配置文件）。

## 录音落在哪

- 默认：`<home>/.dsh/dsh-listen/audio/listen-<日期>-<时间>-<毫秒>.wav`
- 勾上「把转写文本归档到」后：`<home>/.dsh/dsh-listen/transcripts/transcript-*.md`
- 格式固定：16 kHz、单声道、16-bit PCM（语音识别的标准输入）

## 程序接口（不经过 agent）

| 端点 | 作用 |
|---|---|
| `GET /dsh-listen-api/state` | 页面桥、设备、电平、采集状态、WS 中继状态 |
| `GET|POST /dsh-listen-api/record` · `stop` | 录一次 / 停止采集 |
| `GET /dsh-listen-api/media/:id` | 播放一段刚录好的音频（支持 `Range`） |
| `GET|POST /dsh-listen-api/ws` · `ws/start` · `ws/stop` · `ws/kick` | WS 中继状态与启停 |
| `GET|PUT /dsh-listen-api/service/config` · `providers` · `status` · `POST transcribe` | 识别服务配置、探测与转写 |
| `WS /dsh-listen-api/ws`（跟随 DSH 端口） · `ws://127.0.0.1:<端口>/`（独立监听） | 同一个中继的两个入口 |

## 已知边界

- **页面必须打开**：采集发生在打开的那个 DSH 页面里；页面关掉，工具会明确报告「网页端没有连上」。
- **第一次要授权**：麦克风权限按页面授予，设备名也要授权之后才出现。
- **中继只在被要求时转写**：`start` 里 `transcribe:false`（或生产者只说 `relayed`）时，中继只收字节、调不动 HTTP——这样 `listen_record` 不会平白多一次识别。
- **外部 WS 服务按它自己的协议**：插件只按上表推 PCM；对方回什么、怎么回，是对方的事，插件不解析第三方协议。
- **固定 16 kHz 单声道**：够语音识别用，不是音乐录音格式。
- **单次上限**：默认 120 秒（`maxSeconds`）、单次回传 32 MiB（`maxAudioBytes`）、单条 WS 流 32 MiB（`maxPcmBytes`）。
- **没有唤醒词 / 常驻监听**：每次录音都是一次显式调用。
