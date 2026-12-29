/**
 * @file onenet.mjs
 * @brief OneNET Studio 开放接口：2018-10-31 token 算法 + 物模型 HTTP 客户端（仅服务端使用）
 *
 * 鉴权算法（OneNET 2018-10-31 协议）：
 *   res   = products/{productId}（产品级）或 products/{productId}/devices/{deviceName}（设备级）
 *   et    = 过期时间（Unix 秒）= floor(nowMs / 1000) + ttlSec
 *   sign  = base64( hmac_sha1( base64Decode(accessKey), `${et}\nsha1\n${res}\n2018-10-31` ) )
 *   token = version=2018-10-31&res=<urlencoded>&et=<et>&method=sha1&sign=<urlencoded>
 *
 * 实测：本项目设备级 HTTP 签名返回 10403，HTTP 接口默认用产品级签名；设备级仅作兼容回退。
 * 各 value 必须用 encodeURIComponent 编码，res 中的 "/" 必须编码为 %2F。
 */

import { createHmac } from 'node:crypto'

/** OneNET Studio 开放接口根地址 */
export const API_BASE_DEFAULT = 'https://iot-api.heclouds.com'

const TOKEN_VERSION = '2018-10-31'
const TOKEN_METHOD = 'sha1'
const TOKEN_TTL_SEC = 3600
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const AUTH_ERROR_CODES = new Set([10401, 10403])

/**
 * OneNET 调用错误。
 * @property {number|null} code       平台业务 code（如 10403）；HTTP 层/传输层错误为 null
 * @property {string} msg             平台 msg 或本地错误说明
 * @property {number|null} httpStatus HTTP 状态码；传输层错误为 null
 * @property {boolean} retriedWithServerClock 是否已用响应 Date 头校正平台时间重试过
 * @property {string|null} date       最后一次响应的 Date 头原文
 */
export class OneNetError extends Error {
  constructor(message, { code = null, msg = '', httpStatus = null, retriedWithServerClock = false, date = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'OneNetError'
    this.code = code
    this.msg = msg
    this.httpStatus = httpStatus
    this.retriedWithServerClock = retriedWithServerClock === true
    this.date = date
  }
}

/**
 * 校验并解码 AccessKey（Base64 文本）。
 * 允许前后空白；末尾的 '=' 属于 Base64 内容，原样保留参与解码。
 * @param {string} accessKey 平台 AccessKey
 * @returns {Buffer} 解码后的密钥字节
 * @throws {Error} AccessKey 缺失或不是合法 Base64（报错信息不回显密钥）
 */
function decodeAccessKey(accessKey) {
  if (typeof accessKey !== 'string') throw new Error('OneNET 配置错误：AccessKey 必须是字符串')
  const trimmed = accessKey.trim()
  if (!trimmed) throw new Error('OneNET 配置错误：缺少 AccessKey')
  if (trimmed.length % 4 !== 0 || !BASE64_RE.test(trimmed)) {
    throw new Error('OneNET 配置错误：AccessKey 不是合法的 Base64 字符串（检查是否复制完整）')
  }
  return Buffer.from(trimmed, 'base64')
}

/**
 * 校验并规范化 OneNET 接口根地址。
 * 只允许 https；http 仅限本机 localhost / 127.0.0.1 / ::1（测试用）；不允许用户名密码、查询串、锚点；去掉末尾斜杠。
 * @param {string} raw 待校验地址
 * @param {{allowEmpty?: boolean}} [opts] allowEmpty=true 时 null/空串返回 API_BASE_DEFAULT
 * @returns {string} 规范化后的地址
 * @throws {Error} 地址不合法
 */
export function normalizeApiBase(raw, { allowEmpty = false } = {}) {
  if (raw === null || raw === undefined) {
    if (allowEmpty) return API_BASE_DEFAULT
    throw new Error('OneNET 配置错误：apiBase 不能为空')
  }
  if (typeof raw !== 'string') throw new Error('OneNET 配置错误：apiBase 必须是字符串')
  const s = raw.trim()
  if (!s) {
    if (allowEmpty) return API_BASE_DEFAULT
    throw new Error('OneNET 配置错误：apiBase 不能为空')
  }
  let u
  try {
    u = new URL(s)
  } catch {
    throw new Error('OneNET 配置错误：apiBase 不是合法 URL')
  }
  if (u.username || u.password) throw new Error('OneNET 配置错误：apiBase 不能包含用户名或密码')
  if (u.search || u.hash) throw new Error('OneNET 配置错误：apiBase 不能带查询参数或锚点')
  if (u.protocol === 'http:') {
    const host = u.hostname.toLowerCase()
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && host !== '::1') {
      throw new Error('OneNET 配置错误：apiBase 必须使用 https（仅本机 localhost/127.0.0.1 允许 http）')
    }
  } else if (u.protocol !== 'https:') {
    throw new Error('OneNET 配置错误：apiBase 只支持 http(s) 协议')
  }
  return s.replace(/\/+$/, '')
}

/**
 * 计算 OneNET 访问 token。
 * @param {Object} opts
 * @param {string} opts.productId   产品 ID
 * @param {string} [opts.deviceName] 设备名；设备级鉴权必填
 * @param {string} opts.accessKey   AccessKey（Base64 文本，产品级/设备级由 keyLevel 决定）
 * @param {'product'|'device'} [opts.keyLevel='product'] 签名资源级别
 * @param {number} [opts.nowMs=Date.now()] 当前时间（Unix 毫秒），用来算 et
 * @param {number} [opts.ttlSec=3600] token 有效期（秒）
 * @returns {string} token 字符串
 * @throws {Error} productId/deviceName 缺失、keyLevel 非法、AccessKey 不是合法 Base64
 */
export function buildToken({ productId, deviceName, accessKey, keyLevel = 'product', nowMs = Date.now(), ttlSec = TOKEN_TTL_SEC } = {}) {
  if (keyLevel !== 'product' && keyLevel !== 'device') {
    throw new Error(`OneNET 配置错误：keyLevel 只能是 product 或 device（收到 ${String(keyLevel)}）`)
  }
  const pid = typeof productId === 'string' ? productId.trim() : ''
  if (!pid) throw new Error('OneNET 配置错误：缺少 productId')
  const name = typeof deviceName === 'string' ? deviceName.trim() : ''
  if (keyLevel === 'device' && !name) throw new Error('OneNET 配置错误：设备级鉴权缺少 deviceName')
  const key = decodeAccessKey(accessKey)
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) throw new Error('OneNET 配置错误：nowMs 必须是有效数字（Unix 毫秒）')
  if (typeof ttlSec !== 'number' || !Number.isFinite(ttlSec) || ttlSec <= 0) throw new Error('OneNET 配置错误：ttlSec 必须是正数（秒）')

  const res = keyLevel === 'product' ? `products/${pid}` : `products/${pid}/devices/${name}`
  const et = Math.floor(nowMs / 1000 + ttlSec)
  const stringToSign = `${et}\n${TOKEN_METHOD}\n${res}\n${TOKEN_VERSION}`
  const sign = createHmac('sha1', key).update(stringToSign, 'utf8').digest('base64')

  return (
    `version=${encodeURIComponent(TOKEN_VERSION)}` +
    `&res=${encodeURIComponent(res)}` +
    `&et=${et}` +
    `&method=${encodeURIComponent(TOKEN_METHOD)}` +
    `&sign=${encodeURIComponent(sign)}`
  )
}

/**
 * 读取响应头（兼容 fetch Response.headers 与普通对象）。
 * @param {Object} res 响应对象
 * @param {string} name 头名称（大小写不敏感）
 * @returns {string|null} 头值原文，缺失返回 null
 */
function readHeader(res, name) {
  const h = res && res.headers
  if (!h) return null
  if (typeof h.get === 'function') {
    const v = h.get(name)
    return v === undefined || v === null ? null : String(v)
  }
  const lower = name.toLowerCase()
  for (const k of Object.keys(h)) {
    if (k.toLowerCase() === lower) return h[k] === null || h[k] === undefined ? null : String(h[k])
  }
  return null
}

/**
 * 判断一次失败是否属于鉴权类（需要校时后重试）。
 * @param {number|null} httpStatus HTTP 状态码
 * @param {number|null} code 平台业务 code
 * @param {string} msg 平台 msg / 响应文本
 * @returns {boolean}
 */
function isAuthFailure(httpStatus, code, msg) {
  if (httpStatus === 401 || httpStatus === 403) return true
  if (AUTH_ERROR_CODES.has(code)) return true
  const s = String(msg || '').toLowerCase()
  if (!s) return false
  return (
    s.includes('authpermissiondeny') ||
    s.includes('invalid authorization') ||
    s.includes('unauthorized') ||
    s.includes('鉴权') ||
    s.includes('token expired') ||
    s.includes('token invalid') ||
    s.includes('invalid token')
  )
}

/**
 * 物模型 HTTP 客户端。
 * 每次请求都用 now() 重新生成 token；首次遇到鉴权类失败且响应带合法 Date 头时，
 * 用 Date 头换算平台时间重算 token 重试一次，并在返回对象/错误上标记 retriedWithServerClock。
 */
export class OneNetClient {
  #accessKey
  #fetchImpl
  #now
  #timeoutMs
  #lastServerDate = null
  #lastServerNowMs = null

  /**
   * @param {Object} opts
   * @param {string} opts.productId 产品 ID
   * @param {string} [opts.deviceName] 设备名（产品级签名用于 token 时可缺省，但查询/下发接口必填）
   * @param {string} opts.accessKey AccessKey（Base64 文本）
   * @param {'product'|'device'} [opts.keyLevel='product'] 签名级别
   * @param {string} [opts.apiBase=API_BASE_DEFAULT] 接口根地址
   * @param {Function} [opts.fetchImpl=fetch] fetch 实现（测试注入）
   * @param {() => number} [opts.now=() => Date.now()] 本地时钟（Unix 毫秒），测试注入
   * @param {number} [opts.timeoutMs=15000] 单次请求超时（毫秒）
   */
  constructor({
    productId,
    deviceName = '',
    accessKey,
    keyLevel = 'product',
    apiBase = API_BASE_DEFAULT,
    fetchImpl = fetch,
    now = () => Date.now(),
    timeoutMs = 15000,
  } = {}) {
    if (typeof productId !== 'string' || !productId.trim()) throw new Error('OneNET 配置错误：缺少 productId')
    if (keyLevel !== 'product' && keyLevel !== 'device') {
      throw new Error(`OneNET 配置错误：keyLevel 只能是 product 或 device（收到 ${String(keyLevel)}）`)
    }
    if (deviceName !== undefined && deviceName !== null && typeof deviceName !== 'string') {
      throw new Error('OneNET 配置错误：deviceName 必须是字符串')
    }
    if (keyLevel === 'device' && !String(deviceName || '').trim()) throw new Error('OneNET 配置错误：设备级鉴权缺少 deviceName')
    if (typeof fetchImpl !== 'function') throw new Error('OneNET 配置错误：fetchImpl 必须是函数')
    if (typeof now !== 'function') throw new Error('OneNET 配置错误：now 必须是函数')
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('OneNET 配置错误：timeoutMs 必须是正数')
    }
    decodeAccessKey(accessKey)

    this.productId = productId.trim()
    this.deviceName = String(deviceName || '').trim()
    this.keyLevel = keyLevel
    this.apiBase = normalizeApiBase(apiBase)
    this.#accessKey = accessKey.trim()
    this.#fetchImpl = fetchImpl
    this.#now = now
    this.#timeoutMs = timeoutMs
  }

  /** 最近一次响应的 Date 头原文（无则 null） */
  get lastServerDate() {
    return this.#lastServerDate
  }

  /** 最近一次响应 Date 头换算出的平台时间（Unix 毫秒，无法解析则 null） */
  get lastServerNowMs() {
    return this.#lastServerNowMs
  }

  /**
   * 从错误/平台消息中抹掉 AccessKey，保证密钥不出现在任何报错里。
   * @param {*} text 原始文本
   * @returns {string} 脱敏后的文本
   */
  #scrub(text) {
    const s = String(text === undefined || text === null ? '' : text)
    const k = this.#accessKey
    return k ? s.split(k).join('***') : s
  }

  #needDeviceName() {
    if (!this.deviceName) throw new Error('OneNET 配置错误：缺少 deviceName')
    return this.deviceName
  }

  /**
   * 发一次原始请求。成功返回统一信封；非 2xx、非法 JSON、传输失败抛 OneNetError。
   * 业务 code 非 0 时返回 ok:false 的信封，由上层方法决定是否抛错。
   * @param {'GET'|'POST'} method HTTP 方法
   * @param {string} path 以 / 开头的路径（含查询串）
   * @param {Object} [body] JSON body
   * @returns {Promise<{ok:boolean, code:number|null, msg:string, data:*, raw:*, date:string|null, retriedWithServerClock:boolean, httpStatus:number}>}
   */
  async request(method, path, body) {
    const m = String(method || '').toUpperCase()
    if (m !== 'GET' && m !== 'POST') throw new Error(`OneNET 请求方法不支持：${String(method)}`)
    if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('OneNET 请求路径必须以 / 开头')
    const url = this.apiBase + path
    const payload = body !== undefined && body !== null ? JSON.stringify(body) : undefined

    let nowMs = this.#now()
    let retried = false
    let lastDate = null

    for (let attempt = 0; attempt < 2; attempt++) {
      const token = buildToken({
        productId: this.productId,
        deviceName: this.deviceName,
        accessKey: this.#accessKey,
        keyLevel: this.keyLevel,
        nowMs,
        ttlSec: TOKEN_TTL_SEC,
      })
      const init = {
        method: m,
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(this.#timeoutMs),
      }
      if (payload !== undefined) init.body = payload

      let res
      try {
        res = await this.#fetchImpl(url, init)
      } catch (err) {
        const name = err && err.name
        if (name === 'TimeoutError' || name === 'AbortError') {
          throw new OneNetError(`OneNET 请求超时（超过 ${this.#timeoutMs}ms）`, {
            code: null,
            msg: 'timeout',
            httpStatus: null,
            retriedWithServerClock: retried,
            date: lastDate,
            cause: err,
          })
        }
        const detail = this.#scrub((err && err.message) || err)
        throw new OneNetError(`OneNET 请求失败：${detail}`, {
          code: null,
          msg: detail,
          httpStatus: null,
          retriedWithServerClock: retried,
          date: lastDate,
          cause: err,
        })
      }

      const httpStatus = typeof res.status === 'number' ? res.status : res.ok === true ? 200 : 0
      const ok = res.ok === true
      const dateHeader = readHeader(res, 'date')
      const dateMs = dateHeader ? Date.parse(dateHeader) : NaN
      lastDate = dateHeader
      this.#lastServerDate = dateHeader
      this.#lastServerNowMs = Number.isFinite(dateMs) ? dateMs : null

      let text = ''
      try {
        text = await res.text()
      } catch (err) {
        const detail = this.#scrub((err && err.message) || err)
        throw new OneNetError(`OneNET 读取响应失败：${detail}`, {
          code: null,
          msg: detail,
          httpStatus: httpStatus || null,
          retriedWithServerClock: retried,
          date: dateHeader,
          cause: err,
        })
      }
      text = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text)

      let parsed = null
      let parseError = false
      if (ok) {
        try {
          parsed = JSON.parse(text)
        } catch {
          parseError = true
        }
      }
      const isObj = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      const code = isObj && parsed.code !== undefined ? parsed.code : null
      const rawMsg = isObj && typeof parsed.msg === 'string' ? parsed.msg : ''
      const msg = this.#scrub(rawMsg)

      const authFail = isAuthFailure(httpStatus, ok ? code : null, ok ? (rawMsg || text) : text)
      if (attempt === 0 && authFail && Number.isFinite(dateMs)) {
        nowMs = dateMs
        retried = true
        continue
      }

      if (!ok) {
        const snippet = this.#scrub(text.slice(0, 200))
        throw new OneNetError(`OneNET 接口返回 HTTP ${httpStatus}`, {
          code: null,
          msg: snippet,
          httpStatus,
          retriedWithServerClock: retried,
          date: dateHeader,
        })
      }
      if (parseError) {
        throw new OneNetError('OneNET 返回内容不是合法 JSON', {
          code: null,
          msg: '',
          httpStatus,
          retriedWithServerClock: retried,
          date: dateHeader,
        })
      }

      const env = {
        ok: code === 0,
        code,
        msg,
        data: isObj ? parsed.data : undefined,
        raw: parsed,
        date: dateHeader,
        retriedWithServerClock: retried,
      }
      Object.defineProperty(env, 'httpStatus', { value: httpStatus, enumerable: false })
      return env
    }

    // 循环最多走两次；第二次必然在上面 return 或 throw。
    throw new OneNetError('OneNET 请求失败：重试流程异常结束', { code: null, msg: 'retry loop exhausted', httpStatus: null, retriedWithServerClock: retried, date: lastDate })
  }

  /**
   * 业务 code 非 0 时抛 OneNetError。
   * @param {Object} res request() 返回的信封
   * @param {string} what 操作名，用于错误提示
   * @returns {Object} 原信封
   */
  #unwrap(res, what) {
    if (res.ok) return res
    const msg = res.msg || '未知错误'
    throw new OneNetError(`${what}失败（${res.code}）：${msg}`, {
      code: res.code,
      msg: res.msg,
      httpStatus: res.httpStatus ?? null,
      retriedWithServerClock: res.retriedWithServerClock === true,
      date: res.date ?? null,
    })
  }

  /**
   * 读设备最新属性值。
   * GET /thingmodel/query-device-property
   * @returns {Promise<Object>} { ok, code, msg, data:[{identifier, value, time, ...}], raw, date, retriedWithServerClock }
   */
  async queryProperty() {
    const q = `product_id=${encodeURIComponent(this.productId)}&device_name=${encodeURIComponent(this.#needDeviceName())}`
    const res = await this.request('GET', `/thingmodel/query-device-property?${q}`)
    return this.#unwrap(res, '读取设备属性')
  }

  /**
   * 读设备属性历史（平台单次最多约 10 个点，倒序）。
   * GET /thingmodel/query-device-property-history
   * @param {Object} opts
   * @param {string} opts.identifier 属性标识符（如 pitch）
   * @param {number} opts.startTime  起始时间（Unix 毫秒，含）
   * @param {number} opts.endTime    结束时间（Unix 毫秒，含）
   * @param {number} [opts.limit]    可选条数上限；不传则不带 limit 参数（与 App 一致）
   * @returns {Promise<Object>} { ok, code, msg, data:{ list:[{time, value}, ...] }, raw, date, retriedWithServerClock }
   */
  async queryHistory({ identifier, startTime, endTime, limit } = {}) {
    if (typeof identifier !== 'string' || !identifier.trim()) throw new Error('queryHistory 需要属性标识符 identifier')
    if (typeof startTime !== 'number' || !Number.isFinite(startTime) || typeof endTime !== 'number' || !Number.isFinite(endTime)) {
      throw new Error('queryHistory 需要数字型 startTime / endTime（Unix 毫秒）')
    }
    if (endTime < startTime) throw new Error('queryHistory 的 endTime 不能小于 startTime')
    let q =
      `product_id=${encodeURIComponent(this.productId)}` +
      `&device_name=${encodeURIComponent(this.#needDeviceName())}` +
      `&identifier=${encodeURIComponent(identifier.trim())}` +
      `&start_time=${Math.floor(startTime)}` +
      `&end_time=${Math.floor(endTime)}`
    if (limit !== undefined && limit !== null) {
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) throw new Error('queryHistory 的 limit 必须是正整数')
      q += `&limit=${Math.floor(limit)}`
    }
    const res = await this.request('GET', `/thingmodel/query-device-property-history?${q}`)
    return this.#unwrap(res, '读取属性历史')
  }

  /**
   * 设置属性期望值（云→设备）。
   * POST /thingmodel/set-device-desired-property
   * @param {Object} [params] 形如 { speed: 0.3 } 的属性期望值
   * @returns {Promise<Object>} { ok, code, msg, data, raw, date, retriedWithServerClock }
   */
  async setDesired(params) {
    const p = params === undefined || params === null ? {} : params
    if (typeof p !== 'object' || Array.isArray(p)) throw new Error('setDesired 的 params 必须是对象')
    const res = await this.request('POST', '/thingmodel/set-device-desired-property', {
      product_id: this.productId,
      device_name: this.#needDeviceName(),
      params: p,
    })
    return this.#unwrap(res, '设置期望值')
  }

  /**
   * 调用物模型服务。
   * POST /thingmodel/call-service
   *
   * 外层 code===0 只代表平台受理；车端可能回 data:{ok:false}（例如 BLE 已连接时车端忽略云指令），
   * 这里如实保留 data 并用 executed 标记设备是否实际执行，不吞掉失败。
   * @param {string} identifier 服务标识符（如 stop / stand / calibrate / param_get / param_set）
   * @param {Object} [params={}] 服务入参
   * @returns {Promise<{ok:boolean, accepted:boolean, executed:boolean, code:number|null, msg:string, data:*, raw:*, date:string|null, retriedWithServerClock:boolean}>}
   *   ok/accepted=外层平台受理成功；executed=设备未明确回 ok:false；data 为车端应答（如 {ok:false}、{ok:true}、{values:"..."}）
   */
  async callService(identifier, params = {}) {
    if (typeof identifier !== 'string' || !identifier.trim()) throw new Error('callService 需要服务标识符 identifier')
    const p = params === undefined || params === null ? {} : params
    if (typeof p !== 'object' || Array.isArray(p)) throw new Error('callService 的 params 必须是对象')
    const id = identifier.trim()
    const res = await this.request('POST', '/thingmodel/call-service', {
      product_id: this.productId,
      device_name: this.#needDeviceName(),
      identifier: id,
      params: p,
    })
    const env = this.#unwrap(res, `调用服务 ${id}`)
    const data = env.data
    const deviceReportedFailure = data !== null && typeof data === 'object' && data.ok === false
    return {
      ...env,
      accepted: true,
      executed: !deviceReportedFailure,
    }
  }

  /**
   * 连通性自检：读一次设备属性。
   * @returns {Promise<Object>} 同 queryProperty()
   */
  check() {
    return this.queryProperty()
  }
}
