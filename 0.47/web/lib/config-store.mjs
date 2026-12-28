/**
 * @file config-store.mjs
 * @brief OneNET 连接配置的本地持久化（dataDir/onenet.json），仅服务端使用
 *
 * 文件为明文 JSON（权限 0600，目录 0700），包含产品级/设备级 AccessKey，禁止直接返回给浏览器。
 * 对外只暴露 status() / effective() 这类脱敏视图；load() 返回含密钥的完整内部配置。
 * 环境变量 ONENET_PRODUCT_ID / ONENET_DEVICE_NAME / ONENET_PRODUCT_KEY / ONENET_DEVICE_KEY
 * 非空时覆盖对应文件字段（环境变量优先，其余字段仍取自文件）。
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { API_BASE_DEFAULT, OneNetClient, normalizeApiBase } from './onenet.mjs'

const DATA_FILE = 'onenet.json'
const TEXT_FIELDS = ['productId', 'deviceName', 'productAccessKey', 'deviceAccessKey']
const ENV_FIELD_MAP = {
  ONENET_PRODUCT_ID: 'productId',
  ONENET_DEVICE_NAME: 'deviceName',
  ONENET_PRODUCT_KEY: 'productAccessKey',
  ONENET_DEVICE_KEY: 'deviceAccessKey',
}

/** 空文件配置（所有字段默认值） */
function emptyFileConfig() {
  return {
    productId: '',
    deviceName: '',
    productAccessKey: '',
    deviceAccessKey: '',
    apiBase: API_BASE_DEFAULT,
    updatedAt: null,
  }
}

/** 把任意值转成去空白字符串（非字符串 → 空串） */
function asText(v) {
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * OneNET 配置存储。
 * load/save/clear 为同步方法（配置只有几十字节，本地同步读写最简单，await 也可直接使用）；
 * status/effective/client 为同步方法。
 */
export class ConfigStore {
  #file
  #env

  /**
   * @param {Object} opts
   * @param {string} opts.dataDir 数据目录（服务端传入，配置文件为 dataDir/onenet.json）
   * @param {Record<string, string|undefined>} [opts.env=process.env] 环境变量来源（测试注入）
   */
  constructor({ dataDir, env = process.env } = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw new Error('ConfigStore 需要 dataDir')
    this.#file = path.join(dataDir, DATA_FILE)
    this.#env = env || {}
  }

  /** 配置文件绝对/相对路径（dataDir/onenet.json） */
  get file() {
    return this.#file
  }

  /** 数据目录 */
  get dataDir() {
    return path.dirname(this.#file)
  }

  /**
   * 读磁盘文件并规范化字段。
   * @returns {{cfg: Object, exists: boolean}} cfg 为文件内配置，不含环境变量覆盖
   * @throws {Error} 文件不可读或 JSON 损坏
   */
  #readFileConfig() {
    let text
    try {
      text = readFileSync(this.#file, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return { cfg: emptyFileConfig(), exists: false }
      throw new Error(`读取 OneNET 配置失败：${(err && err.code) || (err && err.message) || err}`)
    }
    let obj
    try {
      obj = JSON.parse(text)
    } catch {
      throw new Error('OneNET 配置文件损坏：不是合法 JSON')
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('OneNET 配置文件损坏：内容格式不对')
    }
    const cfg = {
      productId: asText(obj.productId),
      deviceName: asText(obj.deviceName),
      productAccessKey: asText(obj.productAccessKey),
      deviceAccessKey: asText(obj.deviceAccessKey),
      apiBase: API_BASE_DEFAULT,
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : null,
    }
    if (typeof obj.apiBase === 'string' && obj.apiBase.trim()) {
      try {
        cfg.apiBase = normalizeApiBase(obj.apiBase)
      } catch {
        cfg.apiBase = API_BASE_DEFAULT
      }
    }
    return { cfg, exists: true }
  }

  /**
   * 环境变量覆盖项（只看非空的四个 ONENET_* 变量）。
   * @returns {Object} 仅包含被环境变量覆盖的字段
   */
  #envOverrides() {
    const out = {}
    for (const [envName, field] of Object.entries(ENV_FIELD_MAP)) {
      const v = this.#env[envName]
      if (typeof v === 'string' && v.trim() !== '') out[field] = v.trim()
    }
    return out
  }

  /**
   * 文件配置 + 环境变量覆盖后的有效配置。
   * @returns {{cfg: Object, exists: boolean, source: 'env'|'file'|'none'}}
   */
  #merged() {
    const { cfg: fileCfg, exists } = this.#readFileConfig()
    const overrides = this.#envOverrides()
    const hasEnv = Object.keys(overrides).length > 0
    const cfg = { ...fileCfg, ...overrides }
    const source = hasEnv ? 'env' : exists ? 'file' : 'none'
    return { cfg, exists, source }
  }

  /**
   * 原子写入配置文件：先写临时文件（0600），再 rename 替换。
   * @param {Object} cfg 完整文件配置
   * @throws {Error} 写入失败
   */
  #writeFile(cfg) {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 })
    const payload = JSON.stringify(
      {
        productId: cfg.productId,
        deviceName: cfg.deviceName,
        productAccessKey: cfg.productAccessKey,
        deviceAccessKey: cfg.deviceAccessKey,
        apiBase: cfg.apiBase,
        updatedAt: cfg.updatedAt,
      },
      null,
      2,
    ) + '\n'
    const tmp = `${this.#file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' })
      renameSync(tmp, this.#file)
    } catch (err) {
      try {
        unlinkSync(tmp)
      } catch {
        /* 临时文件可能未创建，忽略 */
      }
      throw new Error(`写入 OneNET 配置失败：${(err && err.code) || (err && err.message) || err}`)
    }
  }

  /**
   * 返回含密钥的完整有效配置（文件 + 环境变量覆盖），仅服务端使用，禁止直接发给浏览器。
   * @returns {{productId: string, deviceName: string, productAccessKey: string, deviceAccessKey: string, apiBase: string, updatedAt: string|null, source: 'env'|'file'|'none'}}
   */
  load() {
    const { cfg, exists, source } = this.#merged()
    return {
      productId: cfg.productId,
      deviceName: cfg.deviceName,
      productAccessKey: cfg.productAccessKey,
      deviceAccessKey: cfg.deviceAccessKey,
      apiBase: cfg.apiBase,
      updatedAt: exists ? cfg.updatedAt : null,
      source,
    }
  }

  /**
   * 脱敏状态视图：不含任何密钥字符（无前缀、无长度）。
   * keySource 表示实际会用哪一级密钥签名：有产品级 key → 'product'，否则有设备级 key → 'device'，都没有 → null。
   * source 表示配置来源：环境变量提供了任意字段 → 'env'，否则有文件 → 'file'，否则 'none'。
   * @returns {{configured: boolean, productId: string, deviceName: string, keySource: 'product'|'device'|null, hasProductKey: boolean, hasDeviceKey: boolean, apiBase: string, source: 'env'|'file'|'none', updatedAt: string|null}}
   */
  status() {
    const { cfg, exists, source } = this.#merged()
    const hasProductKey = cfg.productAccessKey !== ''
    const hasDeviceKey = cfg.deviceAccessKey !== ''
    return {
      configured: Boolean(cfg.productId && cfg.deviceName && (hasProductKey || hasDeviceKey)),
      productId: cfg.productId,
      deviceName: cfg.deviceName,
      keySource: hasProductKey ? 'product' : hasDeviceKey ? 'device' : null,
      hasProductKey,
      hasDeviceKey,
      apiBase: cfg.apiBase,
      source,
      updatedAt: exists ? cfg.updatedAt : null,
    }
  }

  /**
   * 保存配置（只改 patch 中给出的字段；undefined 或缺省保持原值；空字符串清空该字段）。
   * productId/deviceName/AccessKey 去前后空白（AccessKey 末尾 '=' 保留）；未知字段忽略。
   * apiBase 可选，空串恢复默认地址；必须是 http(s) URL，http 仅允许 localhost/127.0.0.1/::1。
   * 只保存到文件，不写入环境变量覆盖值。
   * @param {Object} patch 可含 productId / deviceName / productAccessKey / deviceAccessKey / apiBase
   * @returns {Object} 脱敏 status()
   * @throws {Error} patch 非法、字段类型不对或 apiBase 不合法（此时不改动文件）
   */
  save(patch) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('保存 OneNET 配置失败：patch 必须是对象')
    }
    const prev = this.#readFileConfig().cfg
    const next = { ...prev }
    for (const field of TEXT_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(patch, field)) continue
      const v = patch[field]
      if (v === undefined) continue
      if (typeof v !== 'string') throw new Error(`保存 OneNET 配置失败：${field} 必须是字符串`)
      next[field] = v.trim()
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'apiBase') && patch.apiBase !== undefined) {
      next.apiBase = normalizeApiBase(patch.apiBase, { allowEmpty: true })
    }
    next.updatedAt = new Date().toISOString()
    this.#writeFile(next)
    return this.status()
  }

  /**
   * 删除配置文件（环境变量覆盖仍生效）。
   * @returns {Object} 脱敏 status()
   */
  clear() {
    try {
      unlinkSync(this.#file)
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw new Error(`清除 OneNET 配置失败：${(err && err.code) || (err && err.message) || err}`)
      }
    }
    return this.status()
  }

  /**
   * 不含密钥的有效配置摘要，未配置时给出原因。
   * @returns {{configured: boolean, productId: string, deviceName: string, keyLevel: 'product'|'device'|null, apiBase: string, reason?: string}}
   */
  effective() {
    const { cfg } = this.#merged()
    const hasProductKey = cfg.productAccessKey !== ''
    const hasDeviceKey = cfg.deviceAccessKey !== ''
    const keyLevel = hasProductKey ? 'product' : hasDeviceKey ? 'device' : null
    const missing = []
    if (!cfg.productId) missing.push('productId')
    if (!cfg.deviceName) missing.push('deviceName')
    if (!keyLevel) missing.push('AccessKey（产品级或设备级至少填一个）')
    const out = {
      configured: missing.length === 0,
      productId: cfg.productId,
      deviceName: cfg.deviceName,
      keyLevel,
      apiBase: cfg.apiBase,
    }
    if (missing.length > 0) out.reason = `OneNET 未配置：缺少 ${missing.join('、')}`
    return out
  }

  /**
   * 构造已配置的 OneNetClient（有产品级 key 用产品级签名，否则用设备级）。
   * @returns {OneNetClient}
   * @throws {Error} 未配置完整（提示 'OneNET 未配置…'）或 AccessKey 不是合法 Base64
   */
  client() {
    const eff = this.effective()
    if (!eff.configured) throw new Error(eff.reason || 'OneNET 未配置')
    const { cfg } = this.#merged()
    return new OneNetClient({
      productId: eff.productId,
      deviceName: eff.deviceName,
      accessKey: eff.keyLevel === 'product' ? cfg.productAccessKey : cfg.deviceAccessKey,
      keyLevel: eff.keyLevel,
      apiBase: eff.apiBase,
    })
  }
}
