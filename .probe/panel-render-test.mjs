// Renders the settings panels with a React shim: no DOM, no browser. This catches
// the class of mistake a syntax check cannot — a component body that reads a name
// that does not exist, forgets a hook, or drills into a missing snapshot field.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.resolve(here, '..', 'lib', 'client.js'), 'utf8')

const results = []
function check(name, ok, detail) {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

// ------------------------------------------------------------ React shim
const hookState = new Map()
function createElement(type, props, ...children) {
  const resolved = {}
  for (const [key, value] of Object.entries(props ?? {})) {
    resolved[key] = typeof value === 'function' && key.startsWith('on') ? 'fn' : value
  }
  return { type: typeof type === 'function' ? type.name || 'Component' : type, props: resolved, children: children.flat() }
}

let hookIndex = 0
const ReactShim = {
  createElement,
  useState(initial) {
    const index = hookIndex++
    if (!hookState.has(index)) hookState.set(index, typeof initial === 'function' ? initial() : initial)
    return [hookState.get(index), (next) => hookState.set(index, typeof next === 'function' ? next(hookState.get(index)) : next)]
  },
  useEffect() {},
  useCallback(fn) {
    return fn
  },
  useRef(value) {
    return { current: value }
  },
}

const store = new Map()
const windowStub = {
  AudioContext: class {
    constructor() {
      this.sampleRate = 48000
      this.state = 'running'
      this.destination = { connect() {}, disconnect() {} }
    }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createAnalyser() { return { fftSize: 2048, smoothingTimeConstant: 0, connect() {}, disconnect() {}, getFloatTimeDomainData(buf) { buf.fill(0) } } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    resume() { return Promise.resolve() }
  },
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  },
  setInterval: (...args) => setInterval(...args),
  clearInterval: (id) => clearInterval(id),
  setTimeout: (...args) => setTimeout(...args),
  clearTimeout: (id) => clearTimeout(id),
  btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
  atob: (value) => Buffer.from(value, 'base64').toString('binary'),
  URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
  __ModuleLoader__: { load: (definition) => { window.__loaded = definition } },
}
const fetchStub = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, connected: true, provider: 'openai', baseUrl: 'http://127.0.0.1:8080', path: '', model: 'whisper-1', language: '', prompt: '', responseFormat: 'json', timeoutMs: 60000, archive: false, hasToken: false, file: 'C:/x/config.json', outputDir: 'C:/x/transcripts', providers: [{ id: 'openai', label: 'OpenAI', defaultPath: '/v1/audio/transcriptions', defaultModel: 'whisper-1' }], endpoint: { url: 'http://127.0.0.1:8080/v1/audio/transcriptions', model: 'whisper-1', auth: 'none' } }) })

globalThis.window = windowStub
globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' }
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { mediaDevices: { enumerateDevices: async () => [], getUserMedia: async () => { throw new Error('no mic') } } },
})
globalThis.fetch = () => new Promise(() => {})  // the bridge pump must not spin here

// eslint-disable-next-line no-new-func
new Function('window', 'document', 'navigator', 'fetch', 'require', source)(
  windowStub, globalThis.document, globalThis.navigator, globalThis.fetch,
  (name) => (name === 'react' ? ReactShim : {}),
)

const client = window.__loaded.factory((name) => (name === 'react' ? ReactShim : {}))

// ------------------------------------------------------------ render
function render(name) {
  hookIndex = 0
  hookState.clear()
  const component = client[name]
  if (typeof component !== 'function') throw new Error(`${name} is not exported`)
  const tree = component({})
  return tree
}

function collectLabels(tree, out = []) {
  if (tree === null || tree === undefined) return out
  if (Array.isArray(tree)) {
    for (const entry of tree) collectLabels(entry, out)
    return out
  }
  if (typeof tree === 'object') {
    for (const child of tree.children ?? []) collectLabels(child, out)
    if (Array.isArray(tree.children)) {
      for (const child of tree.children) {
        if (typeof child === 'string') out.push(child)
      }
    }
  }
  return out
}

let deviceTree = null
try {
  deviceTree = render('DevicePanel')
  check('DevicePanel renders', Boolean(deviceTree), deviceTree && deviceTree.type)
} catch (error) {
  check('DevicePanel renders', false, `${error.message}\n${error.stack?.split('\n')[1] ?? ''}`)
}

let serviceTree = null
try {
  serviceTree = render('ServicePanel')
  check('ServicePanel renders (loading state)', Boolean(serviceTree), serviceTree && serviceTree.type)
} catch (error) {
  check('ServicePanel renders (loading state)', false, `${error.message}\n${error.stack?.split('\n')[1] ?? ''}`)
}

let panelTree = null
try {
  panelTree = render('AudioPanel')
  const labels = collectLabels(panelTree)
  check('AudioPanel renders', Boolean(panelTree), panelTree && panelTree.type)
  check('tab labels are 输入设备 / 服务', labels.includes('输入设备') && labels.includes('服务'), JSON.stringify(labels))
  check('tablist present', JSON.stringify(panelTree).includes('"role":"tablist"'), '')
  const lastChild = (panelTree.children ?? []).at(-1)
  check('default tab renders DevicePanel', lastChild && lastChild.type === 'DevicePanel', lastChild && lastChild.type)
} catch (error) {
  check('AudioPanel renders', false, `${error.message}\n${error.stack?.split('\n')[1] ?? ''}`)
}

// The device panel's text, flattened, should mention what it is for.
const deviceText = JSON.stringify(deviceTree)
check('device panel names the microphone', deviceText.includes('选择麦克风'), '')
check('device panel shows a level meter', deviceText.includes('输入电平'), '')
check('device panel offers a test recording', deviceText.includes('试录'), '')
check('device panel explains permission', deviceText.includes('请求麦克风权限'), '')

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length === 0 ? 0 : 1)
