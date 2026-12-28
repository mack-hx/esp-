/**
 * @file index.mjs
 * @brief 旧自研语音模块生成器（已废弃占位，仅保留回归）。
 *
 * 真实语音模块硬件型号与串口协议未知，因此生成器按目标适配：
 * - `esp32s3-park`：完整 PlatformIO（Arduino）工程，可编译/可烧录（烧录由用户或烧录适配层另行发起）。
 * - `su03t`：仅配置包（vendor-portable 命令表 + UART 帧表 + C 头文件 + 录音清单），不生成也不烧录固件。
 *
 * 导出：
 * - SCHEMA_VERSION
 * - listTargets() -> 目标清单（含如实 status / flashable / flashNote）
 * - robotDogDefaults() -> 当前平衡机器狗网页默认配置
 * - defaultConfig() -> 旧占位预设（仅测试保留）
 * - validateConfig(input) -> {ok, errors, warnings, value}
 * - generateVoiceProject(input, {outDir, now}) -> 写入 <outDir>/<id>/ 并返回产物描述
 * - DEFAULT_GENERATED_DIR（默认 outDir = <web root>/generated）
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCHEMA_VERSION, defaultConfig, robotDogDefaults, getTargetMeta, listTargets, validateConfig } from './schema.mjs'
import * as esp32s3Park from './targets/esp32s3-park.mjs'
import * as su03t from './targets/su03t.mjs'

export { SCHEMA_VERSION, defaultConfig, robotDogDefaults, listTargets, validateConfig }

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 默认产物根目录：<web root>/generated（相对 voice/index.mjs 解析）。该目录不应提交到 git。 */
export const DEFAULT_GENERATED_DIR = path.resolve(HERE, '..', 'generated')

const RENDERERS = {
  'esp32s3-park': esp32s3Park,
  su03t,
}

/** 产物 id 格式：park-<YYYYMMDD-HHmmss>-<4 位随机字母数字>（本地时间）。 */
export const ARTIFACT_ID_RE = /^park-\d{8}-\d{6}-[A-Za-z0-9]{4}$/

const SUFFIX_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const SUFFIX_RE = /^[A-Za-z0-9]{4}$/
const MAX_ID_ATTEMPTS = 32

function defaultSuffix() {
  const bytes = randomBytes(4)
  let s = ''
  for (let i = 0; i < 4; i++) s += SUFFIX_ALPHABET[bytes[i] % SUFFIX_ALPHABET.length]
  return s
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** 本地时间戳 YYYYMMDD-HHmmss。 */
function formatStamp(d) {
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  )
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 产物内相对路径白名单：只允许字母数字 . _ - 组成的层级，禁止空段、.、..、反斜杠、绝对路径。 */
export function isSafeArtifactPath(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 200) return false
  if (rel.includes('\\') || rel.includes('\0')) return false
  if (rel.startsWith('/')) return false
  for (const part of rel.split('/')) {
    if (part === '' || part === '.' || part === '..') return false
    if (!/^[A-Za-z0-9._-]+$/.test(part)) return false
  }
  return true
}

/**
 * 校验配置并在 outDir 下生成新产物目录 <outDir>/<id>/。
 * @param {object} input 语音配置（见 defaultConfig / validateConfig）
 * @param {{outDir?:string, now?:Date, _makeSuffix?:()=>string}} [options]
 *   outDir 默认 DEFAULT_GENERATED_DIR；now 用于 id 时间戳与 createdAt；_makeSuffix 仅供测试注入随机后缀。
 * @returns {Promise<{id:string, target:string, dir:string, artifactDir:string, flashable:boolean, status:string, manifestPath:string, manifest:object}>}
 * @throws {Error} 校验失败时错误对象带 `.errors`（同 validateConfig 的数组）与 `.code='VOICE_CONFIG_INVALID'`；
 *   id 冲突无法解决时 `.code='VOICE_ID_COLLISION'`。失败时不会留下半成品目录。
 */
export async function generateVoiceProject(input, options = {}) {
  const opts = options ?? {}
  const { outDir = DEFAULT_GENERATED_DIR, now = new Date(), _makeSuffix = defaultSuffix } = opts

  const validation = validateConfig(input)
  if (!validation.ok) {
    const summary = validation.errors.map((e) => `${e.path || '(root)'}: ${e.message}`).join('；')
    const err = new Error(`语音配置校验失败（${validation.errors.length} 项）：${summary}`)
    err.name = 'VoiceConfigError'
    err.code = 'VOICE_CONFIG_INVALID'
    err.errors = validation.errors.map((e) => ({ ...e }))
    throw err
  }
  const config = validation.value
  const meta = getTargetMeta(config.target)
  const renderer = RENDERERS[config.target]
  if (!meta || !renderer) {
    // validateConfig 已保证 target 合法；此处为双重保险。
    const err = new Error(`不支持的 target：${config.target}`)
    err.code = 'VOICE_CONFIG_INVALID'
    err.errors = [{ path: 'target', message: '不支持的 target' }]
    throw err
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError('now 必须是有效的 Date 对象')
  }
  if (typeof outDir !== 'string' || outDir.trim() === '') {
    throw new TypeError('outDir 必须是非空字符串路径')
  }
  if (typeof _makeSuffix !== 'function') {
    throw new TypeError('_makeSuffix 必须是函数')
  }

  const root = path.resolve(outDir)
  await mkdir(root, { recursive: true })

  // 先以非递归 mkdir 抢占唯一目录名：已存在则 EEXIST，绝不覆盖已有产物。
  const stamp = formatStamp(now)
  let id = null
  let dir = null
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
    const suffix = String(_makeSuffix())
    if (!SUFFIX_RE.test(suffix)) {
      const err = new Error('内部错误：产物 id 后缀必须是 4 位字母或数字')
      err.code = 'VOICE_BAD_SUFFIX'
      throw err
    }
    const candidate = `park-${stamp}-${suffix}`
    if (!ARTIFACT_ID_RE.test(candidate)) {
      const err = new Error('内部错误：生成的产物 id 格式非法')
      err.code = 'VOICE_BAD_SUFFIX'
      throw err
    }
    const candidateDir = path.join(root, candidate)
    try {
      await mkdir(candidateDir)
      id = candidate
      dir = candidateDir
      break
    } catch (e) {
      if (e && e.code === 'EEXIST') continue
      throw e
    }
  }
  if (id === null || dir === null) {
    const err = new Error('无法生成唯一的产物 id：随机后缀多次与已有产物冲突，请稍后重试')
    err.code = 'VOICE_ID_COLLISION'
    throw err
  }

  try {
    const rendered = await renderer.render({ config, id, now, meta })
    const files = rendered.files
    if (files === null || typeof files !== 'object') throw new Error('内部错误：渲染器未返回文件表')

    const entries = []
    for (const rel of Object.keys(files).sort()) {
      if (!isSafeArtifactPath(rel)) throw new Error(`内部错误：不安全的产物路径（${String(rel).slice(0, 40)}）`)
      const content = files[rel]
      if (typeof content !== 'string') throw new Error(`内部错误：产物文件内容不是字符串（${rel}）`)
      const abs = path.join(dir, ...rel.split('/'))
      if (abs !== dir && !abs.startsWith(dir + path.sep)) throw new Error(`内部错误：产物路径越界（${rel}）`)
      await mkdir(path.dirname(abs), { recursive: true })
      const buf = Buffer.from(content, 'utf8')
      await writeFile(abs, buf, { flag: 'wx' })
      entries.push({ path: rel, size: buf.length, sha256: sha256Hex(buf) })
    }

    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      id,
      target: config.target,
      targetName: meta.name,
      parkName: config.parkName,
      createdAt: now.toISOString(),
      flashable: meta.flashable,
      status: meta.status,
      files: entries,
      warnings: Array.isArray(validation.warnings) ? [...validation.warnings] : [],
      notes: Array.isArray(rendered.notes) ? [...rendered.notes] : [],
    }
    const manifestPath = path.join(dir, 'manifest.json')
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    await writeFile(manifestPath, manifestBuf, { flag: 'wx' })

    return {
      id,
      target: config.target,
      dir,
      artifactDir: dir,
      flashable: meta.flashable,
      status: meta.status,
      manifestPath,
      manifest,
    }
  } catch (e) {
    // 本次刚创建的新目录：失败则整体清理，避免留下半成品（不会触碰其他已有产物）。
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw e
  }
}
