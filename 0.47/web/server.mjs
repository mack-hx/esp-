/**
 * @file server.mjs
 * @brief 0.47 平衡机器狗本地网页服务：OneNET 接入（真机/模拟）+ 语音模块配置、生成、下载、烧录。
 *
 * 启动：node server.mjs   （默认 127.0.0.1:8787，环境变量 PORT 可覆盖）
 * 边界：只监听本机回环；写 OneNET / 烧录都必须显式确认；未配置凭据或 ?mode=mock 时走内置模拟车。
 */

import http from 'node:http'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, statSync, createReadStream, renameSync, unlinkSync, realpathSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { ConfigStore } from './lib/config-store.mjs'
import { OneNetError } from './lib/onenet.mjs'
import * as voice from './voice/index.mjs'
import * as smartpi from './voice/smartpi.mjs'
import { FlashManager, FlashGuardError, listSerialPorts } from './lib/flash.mjs'

const __filename = fileURLToPath(import.meta.url)
const ROOT_DIR = path.dirname(__filename)

/** @brief 车端物模型 speed 只接受这些离散档位（0 停止；±0.2..0.8 直行；±1.2..1.8 原地转） */
export const SPEED_LEVELS = [0, 0.2, -0.2, 0.4, -0.4, 0.6, -0.6, 0.8, -0.8, 1.2, -1.2, 1.4, -1.4, 1.6, -1.6, 1.8, -1.8]
export const WRITABLE_PROPS = ['pitch', 'roll', 'yaw', 'gz', 'speed', 'led_on', 'led_color', 'led_brightness', 'magnet_on', 'servo1_angle', 'servo2_angle']
/** 需要显式确认（confirm=true）的服务 */
const CONFIRM_SERVICES = new Set(['stand', 'stop', 'calibrate', 'param_save', 'param_set', 'trim_record', 'trim_save', 'trim_clear'])
const READ_SERVICES = new Set(['param_get', 'trim_get'])
const ALL_SERVICES = new Set([...CONFIRM_SERVICES, ...READ_SERVICES])
const ARTIFACT_ID_RE = /^park-\d{8}-\d{6}-[A-Za-z0-9]{4}$/
const HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const FIRMWARE_PATH_RE = /\.(bin|hex|zip|uf2|img|fw|pack|rar|7z|elf)$/i
const MAX_BODY = 256 * 1024

function isLoopbackPeer(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function decodePathId(raw) {
  try { return decodeURIComponent(raw) } catch { throw new HttpError(400, 'BAD_ID', '路径编码不合法') }
}

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

/**
 * @brief 逐层解析 data.values（字符串套 JSON，兼容单层/双层或对象直给）。
 * @returns {{present:boolean, value:any, layers:number, parseError:string|null}}
 */
export function decodeValues(data) {
  if (!data || typeof data !== 'object' || !('values' in data)) {
    return { present: false, value: undefined, layers: 0, parseError: null }
  }
  let cur = data.values
  let layers = 0
  while (typeof cur === 'string' && layers < 4) {
    const t = cur.trim()
    if (t === '') return { present: true, value: cur, layers, parseError: 'values 为空字符串' }
    if (t[0] !== '{' && t[0] !== '[' && t[0] !== '"') return { present: true, value: cur, layers, parseError: null }
    try {
      cur = JSON.parse(t)
      layers++
    } catch {
      return { present: true, value: cur, layers, parseError: 'values 不是合法 JSON' }
    }
  }
  return { present: true, value: cur, layers, parseError: null }
}

/**
 * @brief 把 OneNET query-device-property 的返回整理为「标识符 → 值」的扁平对象。
 */
export function flattenPropertyData(data) {
  const out = {}
  if (!data || typeof data !== 'object') return out
  let src = data.list ?? data.properties ?? data.device_property ?? data
  if (Array.isArray(src)) {
    for (const it of src) {
      if (!it || typeof it !== 'object') continue
      const key = it.identifier ?? it.id ?? it.name
      if (typeof key !== 'string') continue
      const v = it.value !== undefined ? it.value : it
      out[key] = typeof v === 'object' && v !== null && 'value' in v ? v.value : v
    }
    return out
  }
  if (src && typeof src === 'object') {
    for (const [k, v] of Object.entries(src)) {
      if (['id', 'code', 'msg', 'request_id', 'success'].includes(k)) continue
      if (v && typeof v === 'object' && 'value' in v) out[k] = v.value
      else if (v === null || typeof v !== 'object') out[k] = v
    }
  }
  return out
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function checkParamsPayload(payload) {
  const keys = Object.keys(payload)
  if (keys.length === 0) return { ok: false, msg: '参数对象不能为空' }
  if (keys.length > 64) return { ok: false, msg: '参数项过多' }
  for (const k of keys) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(k) || ['__proto__', 'constructor', 'prototype'].includes(k)) {
      return { ok: false, msg: `参数名不合法：${k.slice(0, 40)}` }
    }
    const v = payload[k]
    if (typeof v === 'boolean') continue
    if (typeof v === 'number' && Number.isFinite(v)) continue
    return { ok: false, msg: `参数 ${k} 的值必须是有限数字或布尔` }
  }
  if (JSON.stringify(payload).length > 900) return { ok: false, msg: '参数 JSON 超过物模型 values 长度上限（约 900 字节）' }
  return { ok: true }
}

function checkDesiredParams(params) {
  if (!isPlainObject(params)) return { ok: false, msg: 'params 必须是对象' }
  const keys = Object.keys(params)
  if (keys.length === 0) return { ok: false, msg: 'params 不能为空' }
  for (const k of keys) {
    if (!WRITABLE_PROPS.includes(k)) return { ok: false, msg: `属性 ${k.slice(0, 40)} 不允许写入或不存在` }
    const v = params[k]
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, msg: `属性 ${k} 必须是数字` }
    if (k === 'speed' && !SPEED_LEVELS.includes(v)) {
      return { ok: false, msg: `speed=${v} 不是合法档位，只允许 ${SPEED_LEVELS.join('/')}` }
    }
    if ((k === 'led_on' || k === 'magnet_on') && v !== 0 && v !== 1) return { ok: false, msg: `${k} 只能是 0 或 1` }
    if (k === 'led_color' && (!Number.isInteger(v) || v < 0 || v > 0xffffff)) return { ok: false, msg: 'led_color 必须是 0..16777215 的整数' }
  }
  return { ok: true }
}

/* ───────────────────────── 模拟车（mock） ───────────────────────── */

function defaultMockParams() {
  return {
    bal_kp: 40, bal_ki: 0, bal_kd: 1.2, vel_kp: 12, vel_ki: 0.5, vel_kd: 0,
    turn_kp: 8, turn_ki: 0, turn_kd: 0, stand_kp: 30, stand_kd: 0.8,
    deadzone: 0.5, max_speed: 0.8, _v: 3,
  }
}
function defaultMockTrim() {
  return { n: 3, ref: 100, pz: -16.6, pts: [[100, 0], [120, 8.2], [80, -8.4]] }
}

function createMockCar() {
  const car = {
    ble: false, // 模拟手机 App 蓝牙直控占用
    state: {
      state: 'BALANCING', pitch: 1.24, roll: -0.31, yaw: 0.6, gz: 0.02, speed: 0,
      led_on: 0, led_color: 0xffffff, led_brightness: 80, magnet_on: 0,
      servo1_angle: 100, servo2_angle: 100, motor_l: 0, motor_r: 0, enc_l: 0, enc_r: 0,
      uptime: 182, sw1: 0, sw2: 0,
    },
    params: defaultMockParams(),
    trim: defaultMockTrim(),
  }
  return car
}

function mockEnvelope(data) {
  return { ok: true, code: 0, msg: '', data }
}
/** 模拟 OneNET 属性查询返回结构（data.list） */
function mockPropertyResult(car) {
  car.state.uptime += 1
  const list = Object.entries(car.state).map(([identifier, value]) => ({ identifier, value, time: Date.now() }))
  return mockEnvelope({ list })
}
function mockSetDesired(car, params) {
  if (!car.ble) {
    for (const [k, v] of Object.entries(params)) {
      if (k === 'speed') {
        car.state.speed = v
        car.state.motor_l = Math.round(v * 100)
        car.state.motor_r = Math.round(v * 100)
      } else {
        car.state[k] = v
      }
    }
    return mockEnvelope({})
  }
  // 与真机一致：BLE 直控时平台仍回 code=0 / data={}，但车端忽略
  return mockEnvelope({ ok: false })
}
function mockService(car, identifier, params) {
  if (car.ble) return mockEnvelope({ ok: false })
  if (identifier === 'param_get') return mockEnvelope({ values: JSON.stringify(JSON.stringify(car.params)) })
  if (identifier === 'trim_get') return mockEnvelope({ values: JSON.stringify(JSON.stringify(car.trim)) })
  if (identifier === 'param_set') {
    let payload = {}
    try {
      payload = JSON.parse(params.values)
    } catch {
      return mockEnvelope({ ok: false })
    }
    if (payload && payload._reset === true) car.params = defaultMockParams()
    else {
      for (const [k, v] of Object.entries(payload || {})) {
        if (k.startsWith('_')) {
          if (k === '_v') car.params._v = v
          continue
        }
        car.params[k] = v
      }
    }
    return mockEnvelope({})
  }
  if (identifier === 'param_save') return mockEnvelope({ ok: true })
  if (identifier === 'stop') {
    car.state.speed = 0
    car.state.motor_l = 0
    car.state.motor_r = 0
    car.state.state = 'IDLE'
    return mockEnvelope({ ok: true })
  }
  if (identifier === 'stand') {
    car.state.state = 'BALANCING'
    return mockEnvelope({ ok: true })
  }
  if (identifier === 'calibrate') return mockEnvelope({ ok: true })
  if (identifier === 'trim_record') {
    const n = car.trim.pts.length
    car.trim.pts.push([100 + (n % 5) * 6, +(car.state.pitch - (n % 3)).toFixed(2)])
    car.trim.n = car.trim.pts.length
    return mockEnvelope({ ok: true })
  }
  if (identifier === 'trim_save') return mockEnvelope({ ok: true })
  if (identifier === 'trim_clear') {
    car.trim = { n: 0, ref: car.trim.ref, pz: car.trim.pz, pts: [] }
    return mockEnvelope({ ok: true })
  }
  return { ok: false, code: 2306, msg: `模拟车不支持服务 ${identifier}`, data: null }
}

/* ───────────────────────── 服务实现 ───────────────────────── */

export function createParkServer({
  rootDir = ROOT_DIR,
  dataDir = path.join(rootDir, '.local'),
  generatedDir = path.join(rootDir, 'generated'),
  store = null,
  flash = null,
  env = process.env,
} = {}) {
  const pubDir = path.join(rootDir, 'public')
  const cfgStore = store || new ConfigStore({ dataDir, env })
  const flashManager =
    flash ||
    new FlashManager({
      generatedDir,
      logDir: path.join(dataDir, 'flash-logs'),
      pioBin: 'pio',
    })
  const car = createMockCar()

  function defaultMode() {
    return cfgStore.status().configured ? 'live' : 'mock'
  }

  /** 解析本次请求用真机还是模拟；mode=mock 可强制模拟（演示/验证用） */
  function resolveMode(url) {
    const q = url.searchParams.get('mode')
    if (q === 'mock') return 'mock'
    if (q === 'live') {
      if (!cfgStore.status().configured) throw new HttpError(400, 'NOT_CONFIGURED', 'OneNET 未配置，无法使用 live 模式')
      return 'live'
    }
    return defaultMode()
  }

  async function liveCall(fn) {
    try {
      const r = await fn()
      const ok = !!r && r.ok === true
      const data = r ? r.data ?? null : null
      return { ok, code: r ? r.code : -1, msg: r ? r.msg || '' : '空响应', data, mode: 'live', retriedWithServerClock: !!(r && r.retriedWithServerClock) }
    } catch (e) {
      if (e instanceof OneNetError) {
        return { ok: false, code: e.code ?? -1, msg: e.msg || e.message, data: null, mode: 'live', httpStatus: e.httpStatus }
      }
      return { ok: false, code: -1, msg: e.name === 'TimeoutError' ? 'OneNET 请求超时' : String(e.message || e), data: null, mode: 'live' }
    }
  }

  async function oneNetProperty(mode) {
    if (mode === 'mock') return mockPropertyResult(car)
    return liveCall(() => cfgStore.client().queryProperty())
  }

  async function readbackProperty(mode) {
    try {
      const r = await oneNetProperty(mode)
      if (!r.ok) return { ok: false, msg: r.msg, code: r.code }
      return { ok: true, values: flattenPropertyData(r.data), mode }
    } catch (e) {
      return { ok: false, msg: String(e.message || e), code: -1 }
    }
  }

  /* ---------- 路由处理 ---------- */

  async function handleDesired(body, url) {
    const mode = resolveMode(url)
    const { params, confirm } = body
    const chk = checkDesiredParams(params)
    if (!chk.ok) throw new HttpError(400, 'BAD_PARAMS', chk.msg)
    if (confirm !== true) throw new HttpError(428, 'NEED_CONFIRM', '写入属性会改变车端目标值，需要 confirm=true 确认')
    let r
    if (mode === 'mock') r = mockSetDesired(car, params)
    else r = await liveCall(() => cfgStore.client().setDesired(params))
    const executed = r.ok && !(r.data && r.data.ok === false)
    const readback = await readbackProperty(mode)
    const res = { ok: r.ok, accepted: r.ok, executed, code: r.code, msg: r.msg || '', data: r.data, params, mode, readback }
    if (r.retriedWithServerClock) res.retriedWithServerClock = true
    return res
  }

  async function handleService(body, url) {
    const mode = resolveMode(url)
    const { identifier, payload, confirm } = body
    if (typeof identifier !== 'string' || !ALL_SERVICES.has(identifier)) {
      throw new HttpError(400, 'UNKNOWN_SERVICE', `未知服务：${String(identifier).slice(0, 40)}`)
    }
    const isRead = READ_SERVICES.has(identifier)
    if (!isRead && confirm !== true) {
      throw new HttpError(428, 'NEED_CONFIRM', `调用服务 ${identifier} 会改变车端状态，需要 confirm=true 二次确认`)
    }
    let params = {}
    if (identifier === 'param_set') {
      if (!isPlainObject(payload)) throw new HttpError(400, 'BAD_PARAMS', 'param_set 需要 payload 为参数对象')
      const chk = checkParamsPayload(payload)
      if (!chk.ok) throw new HttpError(400, 'BAD_PARAMS', chk.msg)
      params = { values: JSON.stringify(payload) }
    }
    let r
    if (mode === 'mock') {
      r = mockService(car, identifier, params)
    } else {
      r = await liveCall(() => cfgStore.client().callService(identifier, params))
    }
    const executed = r.ok && !(r.data && r.data.ok === false)
    const res = { ok: r.ok, code: r.code, msg: r.msg || '', data: r.data, identifier, mode, executed, readOnly: isRead }
    if (r.retriedWithServerClock) res.retriedWithServerClock = true
    if (isRead) {
      const dec = decodeValues(r.data)
      res.values = dec.value
      res.valuesPresent = dec.present
      res.parseError = dec.parseError
      res.encodedLayers = dec.layers
    }
    if (!isRead) {
      // 写操作后回读属性，作为「是否真执行」的依据
      res.readback = await readbackProperty(mode)
    }
    return res
  }

  async function handleGenerate(body) {
    try {
      const manifest = await voice.generateVoiceProject(body && body.config, { outDir: generatedDir })
      return { ok: true, id: manifest.id, manifest, downloadUrl: `/api/voice/artifacts/${manifest.id}/download` }
    } catch (e) {
      if (Array.isArray(e.errors)) return { ok: false, code: 'INVALID_CONFIG', errors: e.errors }
      throw e
    }
  }

  function artifactDir(id) {
    if (typeof id !== 'string' || !ARTIFACT_ID_RE.test(id)) throw new HttpError(400, 'BAD_ID', '生成物 ID 不合法')
    const dir = path.resolve(generatedDir, id)
    const root = path.resolve(generatedDir)
    if (!dir.startsWith(root + path.sep)) throw new HttpError(400, 'BAD_ID', '生成物路径越界')
    if (!existsSync(path.join(dir, 'manifest.json'))) throw new HttpError(404, 'NOT_FOUND', '生成物不存在或缺少 manifest.json')
    return dir
  }

  function readManifest(id) {
    const dir = artifactDir(id)
    try {
      return JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    } catch {
      throw new HttpError(500, 'BAD_MANIFEST', 'manifest.json 无法解析')
    }
  }

  function listArtifacts() {
    let names = []
    try {
      names = readdirSync(generatedDir).filter((n) => ARTIFACT_ID_RE.test(n))
    } catch {
      return []
    }
    const out = []
    for (const id of names) {
      try {
        const m = readManifest(id)
        out.push({
          id, target: m.target, parkName: m.parkName, flashable: m.flashable === true,
          createdAt: m.createdAt, status: m.status || (m.flashable ? 'flashable' : 'config-only'),
          warnings: Array.isArray(m.warnings) ? m.warnings.length : 0,
        })
      } catch {
        // 跳过损坏的生成物
      }
    }
    out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    return out.slice(0, 50)
  }

  function buildZip(id) {
    return new Promise((resolve, reject) => {
      const dir = artifactDir(id)
      const zipDir = path.join(dataDir, 'zips')
      mkdirSync(zipDir, { recursive: true, mode: 0o700 })
      const zipPath = path.join(zipDir, `${id}.zip`)
      const child = spawn('/usr/bin/zip', ['-rq', zipPath, '.', '-x', '*.pio*', '-x', '*.DS_Store'], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
      let err = ''
      child.stderr.on('data', (b) => (err += String(b)))
      child.on('error', reject)
      child.on('close', (code) => {
        if (code === 0 && existsSync(zipPath)) resolve(zipPath)
        else reject(new HttpError(500, 'ZIP_FAILED', `打包失败：${err.slice(0, 200)}`))
      })
    })
  }

  /* ---------- SmartPi（智能公元）配置包与固件登记 ---------- */

  function smartpiDir(id) {
    if (typeof id !== 'string' || !smartpi.SMARTPI_ID_RE.test(id)) throw new HttpError(400, 'BAD_ID', 'SmartPi 配置包 ID 不合法')
    const dir = path.resolve(generatedDir, id)
    if (!existsSync(path.join(dir, 'manifest.json'))) throw new HttpError(404, 'NOT_FOUND', 'SmartPi 配置包不存在')
    return dir
  }

  function buildSmartPiZip(id) {
    return new Promise((resolve, reject) => {
      const dir = smartpiDir(id)
      const zipDir = path.join(dataDir, 'zips-smartpi')
      mkdirSync(zipDir, { recursive: true, mode: 0o700 })
      const zipPath = path.join(zipDir, `${id}.zip`)
      const tmpPath = path.join(zipDir, `${id}.${randomBytes(6).toString('hex')}.tmp.zip`)
      const child = spawn('/usr/bin/zip', ['-rq', tmpPath, '.', '-x', '*.DS_Store'], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
      let err = ''
      child.stderr.on('data', (b) => (err += String(b)))
      child.on('error', (e) => { try { unlinkSync(tmpPath) } catch { /* 未生成 */ } reject(e) })
      child.on('close', (code) => {
        if (code === 0 && existsSync(tmpPath)) {
          try { renameSync(tmpPath, zipPath); resolve(zipPath) } catch (e) { reject(e) }
        } else {
          try { unlinkSync(tmpPath) } catch { /* 未生成 */ }
          reject(new HttpError(500, 'ZIP_FAILED', `打包失败：${err.slice(0, 200)}`))
        }
      })
    })
  }

  function handleSmartPiPlan(body) {
    try {
      return smartpi.buildSmartPiPlan({ ...(body && body.config ? body.config : {}), model: body && body.model })
    } catch (e) {
      throw new HttpError(422, 'INVALID_SMARTPI_CONFIG', String(e && e.message ? e.message : e))
    }
  }

  function handleSmartPiExport(body) {
    try {
      const r = smartpi.exportSmartPiBundle({ ...(body && body.config ? body.config : {}), model: body && body.model }, { outDir: generatedDir })
      return { ok: true, id: r.id, downloadUrl: `/api/smartpi/artifacts/${r.id}/download`, plan: r.plan, manifest: r.manifest, note: '仅配置清单/协议/主控头文件；不含语音固件，未烧录' }
    } catch (e) {
      throw new HttpError(422, 'INVALID_SMARTPI_CONFIG', String(e && e.message ? e.message : e))
    }
  }

  function smartpiFirmwareFile() { return path.join(dataDir, 'smartpi-firmware.json') }
  function listSmartPiFirmware() {
    try { const a = JSON.parse(readFileSync(smartpiFirmwareFile(), 'utf8')); return Array.isArray(a) ? a : [] } catch { return [] }
  }
  function resolveFirmwarePath(raw) {
    const p = path.resolve(raw.replace(/^~(?=\/)/, process.env.HOME || '~'))
    let rp
    try { rp = realpathSync(p) } catch { throw new HttpError(404, 'FIRMWARE_NOT_FOUND', '找不到该文件（请先确认已从智能公元平台下载到本机）') }
    if (rp === dataDir || rp.startsWith(dataDir + path.sep)) throw new HttpError(400, 'BAD_PATH', '不能登记本服务私密配置目录中的文件')
    if (rp.split(path.sep).some((seg) => seg.startsWith('.'))) throw new HttpError(400, 'BAD_PATH', '固件文件不能位于隐藏目录或使用隐藏文件名')
    if (!FIRMWARE_PATH_RE.test(rp)) throw new HttpError(400, 'BAD_PATH', '仅可登记固件或固件包（bin/hex/zip/uf2/img/fw/pack/rar/7z/elf）')
    return rp
  }
  async function handleFirmwareRegister(body) {
    const raw = body && typeof body.path === 'string' ? body.path.trim() : ''
    if (!raw) throw new HttpError(400, 'BAD_PATH', '请填写官方下载的固件文件本机路径')
    const p = resolveFirmwarePath(raw)
    const st = statSync(p)
    if (!st.isFile()) throw new HttpError(400, 'NOT_FILE', '路径不是普通文件')
    if (st.size <= 0 || st.size > 256 * 1024 * 1024) throw new HttpError(400, 'BAD_SIZE', '固件大小超出 1B..256MB 合理范围')
    const sha256 = await new Promise((resolve, reject) => {
      const h = createHash('sha256')
      const rs = createReadStream(p)
      rs.on('error', reject); rs.on('data', (c) => h.update(c)); rs.on('end', () => resolve(h.digest('hex')))
    })
    const rec = { name: path.basename(p), size: st.size, sha256, source: 'smartpi.cn 官方生成并下载（用户声明）', registeredAt: new Date().toISOString(), status: 'registered-not-flashed', note: '仅登记校验，未烧录；烧录须按官方固件包说明并由用户/r5 操作' }
    const list = listSmartPiFirmware()
    const dup = list.find((x) => x.sha256 === rec.sha256)
    if (!dup) { list.unshift(rec); mkdirSync(dataDir, { recursive: true, mode: 0o700 }); writeFileSync(smartpiFirmwareFile(), JSON.stringify(list.slice(0, 50), null, 2), { mode: 0o600 }) }
    return { ok: true, firmware: dup || rec, duplicate: !!dup }
  }

  async function handleFlashStart(body) {
    const { id, port, confirm } = body
    const manifest = readManifest(id)
    if (confirm !== true) throw new HttpError(428, 'NEED_CONFIRM', '烧录会覆盖语音模块原有固件，需要显式勾选确认（confirm=true）')
    try {
      const r = await flashManager.start(manifest, { port, confirm })
      return { ok: true, jobId: r.jobId, port: r.port, artifact: id }
    } catch (e) {
      if (e instanceof FlashGuardError) throw new HttpError(e.httpStatus || 409, e.code, e.message, e.extra)
      throw e
    }
  }

  /* ---------- HTTP 基础 ---------- */

  function sendJson(res, status, obj) {
    const buf = Buffer.from(JSON.stringify(obj))
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(buf)
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      let tooLarge = false
      req.on('data', (c) => {
        if (tooLarge) return
        size += c.length
        if (size > MAX_BODY) {
          tooLarge = true
          reject(new HttpError(413, 'TOO_LARGE', '请求体过大'))
          return
        }
        chunks.push(c)
      })
      req.on('end', () => {
        if (tooLarge) return
        const text = Buffer.concat(chunks).toString('utf8')
        if (!text.trim()) return resolve({})
        try {
          const v = JSON.parse(text)
          if (!isPlainObject(v)) return reject(new HttpError(400, 'BAD_JSON', '请求体必须是 JSON 对象'))
          resolve(v)
        } catch {
          reject(new HttpError(400, 'BAD_JSON', '请求体不是合法 JSON'))
        }
      })
      req.on('error', reject)
    })
  }

  const STATIC = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'],
  }

  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host || '').trim()
      if (!HOST_RE.test(host)) throw new HttpError(403, 'BAD_HOST', '仅允许通过 127.0.0.1 / localhost 访问')
      if (!isLoopbackPeer(req.socket && req.socket.remoteAddress)) throw new HttpError(403, 'BAD_PEER', '仅允许本机回环连接')
      const url = new URL(req.url, 'http://127.0.0.1')
      const p = url.pathname
      const m = req.method || 'GET'

      if (m === 'GET' && STATIC[p]) {
        const [file, type] = STATIC[p]
        const buf = await readFile(path.join(pubDir, file))
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
        res.end(buf)
        return
      }

      if (m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE') {
        const ct = String(req.headers['content-type'] || '')
        if (!/^application\/json\b/i.test(ct)) throw new HttpError(415, 'BAD_CONTENT_TYPE', '写请求必须使用 Content-Type: application/json')
      }

      /* ---- 状态与配置 ---- */
      if (m === 'GET' && p === '/api/status') {
        const st = cfgStore.status()
        return sendJson(res, 200, {
          ok: true, version: '0.47-web-1', defaultMode: defaultMode(),
          configured: st.configured, config: st, targets: voice.listTargets(), schemaVersion: voice.SCHEMA_VERSION,
          mock: { ble: car.ble },
          serial: { ports: listSerialPorts() },
          flash: { busy: flashManager.hasRunningJob() },
          serverTime: Date.now(),
        })
      }
      if (m === 'POST' && p === '/api/config') {
        const body = await readBody(req)
        let st
        try {
          st = cfgStore.save(body)
        } catch (e) {
          throw new HttpError(400, 'BAD_CONFIG', String(e && e.message ? e.message : e))
        }
        return sendJson(res, 200, { ok: true, config: st })
      }
      if (m === 'DELETE' && p === '/api/config') {
        const st = cfgStore.clear()
        return sendJson(res, 200, { ok: true, config: st })
      }

      /* ---- 模拟车控制（仅影响 mock 后端） ---- */
      if (m === 'POST' && p === '/api/mock/ble') {
        const body = await readBody(req)
        if (typeof body.connected !== 'boolean') throw new HttpError(400, 'BAD_PARAMS', 'connected 必须是布尔值')
        car.ble = body.connected
        return sendJson(res, 200, { ok: true, mock: { ble: car.ble } })
      }
      if (m === 'POST' && p === '/api/mock/reset') {
        Object.assign(car, createMockCar())
        return sendJson(res, 200, { ok: true, mock: { ble: car.ble } })
      }

      /* ---- OneNET 读写 ---- */
      if (m === 'GET' && p === '/api/onenet/property') {
        const mode = resolveMode(url)
        const r = await oneNetProperty(mode)
        const values = r.ok ? flattenPropertyData(r.data) : null
        const out = { ok: r.ok, code: r.code, msg: r.msg || '', data: r.data, values, mode }
        if (r.retriedWithServerClock) out.retriedWithServerClock = true
        return sendJson(res, 200, out)
      }
      if (m === 'POST' && p === '/api/onenet/desired') {
        const body = await readBody(req)
        return sendJson(res, 200, await handleDesired(body, url))
      }
      if (m === 'POST' && p === '/api/onenet/service') {
        const body = await readBody(req)
        return sendJson(res, 200, await handleService(body, url))
      }

      /* ---- SmartPi（智能公元）配置包 ---- */
      if (m === 'GET' && p === '/api/smartpi/meta') {
        return sendJson(res, 200, { ok: true, platform: smartpi.SMART_PI_URL, models: ['CI-03T', 'SU-03T', 'CI-96Z', 'JX-A7T', '其他（以平台与实物为准）'], firmware: listSmartPiFirmware(), note: '语音固件由智能公元平台生成并下载；本服务只生成填写清单与主控接收头文件，不代生成/烧录语音固件' })
      }
      if (m === 'POST' && p === '/api/smartpi/plan') {
        const plan = handleSmartPiPlan(await readBody(req))
        return sendJson(res, 200, { ok: true, plan })
      }
      if (m === 'POST' && p === '/api/smartpi/export') {
        return sendJson(res, 201, handleSmartPiExport(await readBody(req)))
      }
      if (m === 'GET' && p === '/api/smartpi/artifacts') {
        return sendJson(res, 200, { ok: true, artifacts: smartpi.listSmartPiBundles(generatedDir), firmware: listSmartPiFirmware() })
      }
      let sm = p.match(/^\/api\/smartpi\/artifacts\/([^/]+)\/download$/)
      if (m === 'GET' && sm) {
        const id = decodePathId(sm[1])
        const zipPath = await buildSmartPiZip(id)
        const stz = statSync(zipPath)
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': stz.size, 'Content-Disposition': `attachment; filename="${id}.zip"`, 'Cache-Control': 'no-store' })
        createReadStream(zipPath).pipe(res)
        return
      }
      if (m === 'POST' && p === '/api/smartpi/firmware/register') {
        return sendJson(res, 200, await handleFirmwareRegister(await readBody(req)))
      }

      /* ---- 语音生成 ---- */
      if (m === 'GET' && p === '/api/voice/defaults') {
        return sendJson(res, 200, { ok: true, config: voice.robotDogDefaults(), targets: voice.listTargets(), schemaVersion: voice.SCHEMA_VERSION })
      }
      if (m === 'POST' && p === '/api/voice/validate') {
        const body = await readBody(req)
        const r = voice.validateConfig(body.config)
        return sendJson(res, 200, { ok: r.ok, errors: r.errors || [], warnings: r.warnings || [], value: r.value ?? null })
      }
      if (m === 'POST' && p === '/api/voice/generate') {
        const body = await readBody(req)
        const r = await handleGenerate(body)
        return sendJson(res, r.ok ? 201 : 422, r)
      }
      if (m === 'GET' && p === '/api/voice/artifacts') {
        return sendJson(res, 200, { ok: true, artifacts: listArtifacts() })
      }

      /* ---- 生成物：详情 / 下载 ---- */
      let mm = p.match(/^\/api\/voice\/artifacts\/([^/]+)$/)
      if (m === 'GET' && mm) {
        const id = decodePathId(mm[1])
        const manifest = readManifest(id)
        return sendJson(res, 200, { ok: true, manifest, downloadUrl: `/api/voice/artifacts/${id}/download` })
      }
      mm = p.match(/^\/api\/voice\/artifacts\/([^/]+)\/download$/)
      if (m === 'GET' && mm) {
        const id = decodePathId(mm[1])
        const zipPath = await buildZip(id)
        const st = statSync(zipPath)
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': st.size,
          'Content-Disposition': `attachment; filename="${id}.zip"`,
          'Cache-Control': 'no-store',
        })
        createReadStream(zipPath).pipe(res)
        return
      }

      /* ---- 烧录 ---- */
      if (m === 'GET' && p === '/api/flash/ports') {
        return sendJson(res, 200, { ok: true, ports: listSerialPorts(), busy: flashManager.hasRunningJob() })
      }
      if (m === 'POST' && p === '/api/flash/start') {
        const body = await readBody(req)
        return sendJson(res, 202, await handleFlashStart(body))
      }
      mm = p.match(/^\/api\/flash\/job\/([^/]+)$/)
      if (m === 'GET' && mm) {
        const job = flashManager.getJob(decodePathId(mm[1]))
        if (!job) throw new HttpError(404, 'NO_JOB', '没有这个烧录任务')
        return sendJson(res, 200, { ok: true, job })
      }

      throw new HttpError(404, 'NOT_FOUND', `没有路由：${m} ${p}`)
    } catch (e) {
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          /* 已断开 */
        }
        return
      }
      if (e instanceof HttpError) {
        sendJson(res, e.status, { ok: false, code: e.code, msg: e.message, ...e.extra })
      } else {
        sendJson(res, 500, { ok: false, code: 'INTERNAL', msg: String(e && e.message ? e.message : e) })
      }
    }
  })

  return { server, store: cfgStore, flash: flashManager, mock: car }
}

/* ---------- 直接运行：监听 ---------- */

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename
if (isMain) {
  const port = Number(process.env.PORT || 8787)
  const host = process.env.HOST || '127.0.0.1'
  if (!LOOPBACK_HOSTS.has(host)) {
    console.error(`[esp-robotdog-web] 拒绝启动：HOST=${host} 不是回环地址；本工具只允许 127.0.0.1 / localhost / ::1`)
    process.exit(1)
  }
  const { server } = createParkServer()
  server.on('error', (e) => {
    console.error(`[esp-robotdog-web] 启动失败：${e.code || ''} ${e.message}`)
    process.exit(1)
  })
  server.listen(port, host, () => {
    console.log(`[esp-robotdog-web] 0.47 网页控制台已启动： http://${host === '127.0.0.1' ? '127.0.0.1' : host}:${port}`)
  })
}
