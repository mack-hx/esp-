// 旧自研语音占位：配置校验与产物生成测试（零依赖，node --test）。不调用 pio、不访问网络、不触碰真实 generated/。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ARTIFACT_ID_RE,
  DEFAULT_GENERATED_DIR,
  SCHEMA_VERSION,
  defaultConfig,
  generateVoiceProject,
  isSafeArtifactPath,
  listTargets,
  validateConfig,
} from '../voice/index.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '..')
const SECRET_KEY = 'TEST_ACCESS_KEY_0123456789_DO_NOT_LEAK'
const TEST_PASSWORD = 'test-password-123'
const FIXED_NOW = new Date(2026, 11, 26, 9, 30, 5)

async function makeTmp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'park-voice-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function withCreds() {
  const c = defaultConfig()
  c.wifi = { ssid: 'Park-Guest', password: TEST_PASSWORD }
  c.productId = 'PID_TEST_01'
  c.deviceName = 'park-car-01'
  c.productAccessKey = SECRET_KEY
  return c
}

function errsOf(mutator) {
  const cfg = structuredClone(defaultConfig())
  if (typeof mutator === 'function') mutator(cfg)
  return validateConfig(cfg)
}

function expectInvalid(mutator, pathExpected, msgRe) {
  const r = errsOf(mutator)
  assert.equal(r.ok, false, `expected invalid at ${pathExpected}`)
  const hit = r.errors.find((e) => e.path === pathExpected && (!msgRe || msgRe.test(e.message)))
  assert.ok(hit, `expected error at "${pathExpected}" ~ ${msgRe}; got ${JSON.stringify(r.errors)}`)
  assert.equal(r.warnings.length, 0)
  return r
}

function expectValid(mutator) {
  const r = errsOf(mutator)
  assert.equal(r.ok, true, `expected valid, got ${JSON.stringify(r.errors)}`)
  assert.equal(r.errors.length, 0)
  return r
}

async function walkDir(dir, base = '') {
  const out = []
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${ent.name}` : ent.name
    if (ent.isDirectory()) out.push(...(await walkDir(path.join(dir, ent.name), rel)))
    else out.push(rel)
  }
  return out.sort()
}

async function verifyManifest(dir) {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
  for (const f of manifest.files) {
    assert.ok(isSafeArtifactPath(f.path), `unsafe manifest path ${f.path}`)
    assert.deepEqual(Object.keys(f).sort(), ['path', 'sha256', 'size'])
    const buf = await readFile(path.join(dir, ...f.path.split('/')))
    assert.equal(f.size, buf.length, `size mismatch ${f.path}`)
    assert.equal(f.sha256, createHash('sha256').update(buf).digest('hex'), `sha256 mismatch ${f.path}`)
  }
  const onDisk = (await walkDir(dir)).filter((p) => p !== 'manifest.json')
  assert.deepEqual(manifest.files.map((f) => f.path), onDisk)
  return manifest
}

/** 返回“未转义双引号个数为奇数”的行号（用于确认 C 字符串没有裸换行/漏转义）。 */
function oddQuoteLines(text) {
  const bad = []
  text.split('\n').forEach((line, i) => {
    let count = 0
    for (let k = 0; k < line.length; k++) {
      const ch = line[k]
      if (ch === '\\') {
        k++
        continue
      }
      if (ch === '"') count++
    }
    if (count % 2 !== 0) bad.push(i + 1)
  })
  return bad
}

// ───────────────────────── 1. API 与目标元数据 ─────────────────────────

test('SCHEMA_VERSION 与 listTargets：两个目标、如实状态、返回副本', () => {
  assert.equal(SCHEMA_VERSION, 1)
  const targets = listTargets()
  assert.ok(Array.isArray(targets))
  assert.deepEqual(targets.map((t) => t.id).sort(), ['esp32s3-park', 'su03t'])
  for (const t of targets) {
    assert.deepEqual(Object.keys(t).sort(), ['description', 'flashNote', 'flashable', 'id', 'name', 'status'])
    assert.equal(typeof t.name, 'string')
    assert.ok(t.name.length > 0)
    assert.equal(typeof t.description, 'string')
    assert.ok(t.description.length > 0)
    assert.equal(typeof t.flashNote, 'string')
    assert.ok(t.flashNote.length > 0)
    assert.equal(typeof t.flashable, 'boolean')
    assert.ok(['compile-verified', 'config-only'].includes(t.status))
  }
  const esp = targets.find((t) => t.id === 'esp32s3-park')
  assert.equal(esp.name, 'ESP32-S3 平衡机器狗语音桥接终端（已废弃占位）')
  assert.equal(esp.flashable, true)
  // 只有真实 pio 编译通过后才允许为 compile-verified；当前工具链下载未完成，如实保持 config-only。
  assert.equal(esp.status, 'config-only')
  assert.match(esp.flashNote, /PlatformIO/)

  const su = targets.find((t) => t.id === 'su03t')
  assert.equal(su.name, 'SU-03T 通用配置包')
  assert.equal(su.flashable, false)
  assert.equal(su.status, 'config-only')
  assert.ok(su.flashNote.includes('需在厂商平台导入/生成固件，本工具不直接烧录'))

  // 返回的是副本：外部修改不污染内部清单。
  targets[0].name = 'hacked'
  targets[0].flashable = false
  assert.equal(listTargets().find((t) => t.id === 'esp32s3-park').name, 'ESP32-S3 平衡机器狗语音桥接终端（已废弃占位）')
  assert.equal(listTargets().find((t) => t.id === 'esp32s3-park').flashable, true)
})

// ───────────────────────── 2. 默认预设 ─────────────────────────

test('defaultConfig：完整智能公园预设，通过校验，运动速度安全（≤0.2）', () => {
  const d = defaultConfig()
  assert.equal(d.schemaVersion, 1)
  assert.equal(d.parkName, '星语公园')
  assert.equal(d.target, 'esp32s3-park')
  assert.equal(d.wakeWord, '小星小星')
  assert.deepEqual(d.wifi, { ssid: '', password: '' })
  assert.equal(d.productId, '')
  assert.equal(d.deviceName, '')
  assert.equal(d.productAccessKey, '')
  assert.deepEqual(d.hardware, {
    voiceUart: { rxPin: 18, txPin: 17, baud: 9600 },
    mp3: { txPin: 5, volume: 25 },
    bootTrack: 1,
  })
  assert.ok(Array.isArray(d.prompts) && d.prompts.length >= 3 && d.prompts.length <= 30)
  assert.deepEqual(d.prompts[0], { id: 1, title: '欢迎语', text: '欢迎来到星语公园，需要帮助请呼叫小星。' })
  assert.deepEqual(d.commands, [
    { id: 1, phrase: '你好小星', replyText: '你好，我是公园向导小星。', replyTrack: 2, action: { type: 'none' } },
    { id: 2, phrase: '停一下', replyText: '好的，已发送急停。', replyTrack: 3, action: { type: 'onenet_service', identifier: 'stop' } },
    { id: 3, phrase: '起立', replyText: '收到，小车准备起立。', replyTrack: 4, action: { type: 'onenet_service', identifier: 'stand' } },
    { id: 4, phrase: '向前走', replyText: '收到，小车向前移动。', replyTrack: 5, action: { type: 'onenet_desired', property: 'speed', value: 0.2 } },
    { id: 5, phrase: '回到公园入口', replyText: '好的，已发送停止。', replyTrack: 6, action: { type: 'onenet_desired', property: 'speed', value: 0 } },
  ])
  for (const c of d.commands) {
    if (c.action.type === 'onenet_desired' && c.action.property === 'speed') {
      assert.ok(Math.abs(c.action.value) <= 0.2, 'default motion command must stay ≤ 0.2')
    }
  }
  const r = validateConfig(d)
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.value, d)
  // 每次返回全新对象。
  d.prompts[0].title = 'x'
  d.commands[0].action.type = 'hacked'
  assert.equal(defaultConfig().prompts[0].title, '欢迎语')
  assert.equal(defaultConfig().commands[0].action.type, 'none')
})

// ───────────────────────── 3. 校验：归一化与边界 ─────────────────────────

test('validateConfig：归一化（trim、-0→0、动作清洗）、不修改输入、字段白名单', () => {
  const cfg = withCreds()
  cfg.parkName = '  星语公园  '
  cfg.wakeWord = '\t小星小星 '
  cfg.wifi.ssid = ' Park-Guest '
  cfg.prompts[0].title = ' 欢迎语 '
  cfg.prompts[0].text = '  欢迎来到星语公园。  '
  cfg.commands[0].phrase = ' 你好小星 '
  cfg.commands[0].replyText = ' 你好。 '
  cfg.commands[0].action = { type: 'none', junk: true }
  cfg.commands[3].action = { type: 'onenet_desired', property: 'speed', value: -0 }
  cfg.commands[4].replyText = ''
  const snapshot = JSON.stringify(cfg)
  const r = validateConfig(cfg)
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.equal(JSON.stringify(cfg), snapshot, 'input must not be mutated')
  const v = r.value
  assert.equal(v.parkName, '星语公园')
  assert.equal(v.wakeWord, '小星小星')
  assert.equal(v.wifi.ssid, 'Park-Guest')
  assert.equal(v.prompts[0].title, '欢迎语')
  assert.equal(v.prompts[0].text, '欢迎来到星语公园。')
  assert.equal(v.commands[0].phrase, '你好小星')
  assert.equal(v.commands[0].replyText, '你好。')
  assert.deepEqual(v.commands[0].action, { type: 'none' })
  assert.equal(v.commands[3].action.value, 0)
  assert.ok(Object.is(v.commands[3].action.value, 0), '-0 must be normalized to +0')
  assert.equal(v.commands[4].replyText, '')
  assert.deepEqual(Object.keys(v).sort(), [
    'commands', 'deviceName', 'hardware', 'parkName', 'productAccessKey', 'productId',
    'prompts', 'schemaVersion', 'target', 'wakeWord', 'wifi',
  ])
  for (const c of v.commands) {
    assert.deepEqual(Object.keys(c).sort(), ['action', 'id', 'phrase', 'replyText', 'replyTrack'])
    assert.equal(JSON.stringify(c.action).includes('junk'), false)
  }
  assert.deepEqual(Object.keys(v.wifi).sort(), ['password', 'ssid'])
  // 完整凭据 + 非空 SSID：不应再出现 WiFi/OneNET 缺失告警。
  assert.equal(r.warnings.some((w) => w.includes('未配置 WiFi') || w.includes('OneNET 凭据不完整')), false)
})

test('validateConfig：空可选字段合法并给出 warnings；任意垃圾输入不抛异常', () => {
  const r = validateConfig(defaultConfig())
  assert.equal(r.ok, true)
  assert.ok(r.warnings.some((w) => w.includes('未配置 WiFi SSID')))
  assert.ok(r.warnings.some((w) => w.includes('OneNET 凭据不完整')))
  for (const junk of [undefined, null, 0, 1, true, 'x', [], [defaultConfig()], { target: [] }]) {
    const res = validateConfig(junk)
    assert.equal(res.ok, false)
    assert.ok(Array.isArray(res.errors) && res.errors.length > 0)
  }
  const nonObj = validateConfig(null)
  assert.deepEqual(nonObj.errors[0].path, '')
  const missingAll = validateConfig({})
  assert.equal(missingAll.ok, false)
  const paths = new Set(missingAll.errors.map((e) => e.path))
  for (const p of ['parkName', 'wakeWord', 'target', 'hardware.voiceUart.rxPin', 'prompts', 'commands']) {
    assert.ok(paths.has(p), `missing expected error path ${p}`)
  }
})

test('validateConfig：边界值合法（长度上限、曲目/音量/GPIO/波特率/速度/颜色）', () => {
  // 文本上界
  const big = defaultConfig()
  big.parkName = '园'.repeat(24)
  big.wakeWord = '星'.repeat(12)
  big.prompts = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    title: '题'.repeat(24),
    text: '文'.repeat(120),
  }))
  big.commands = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    phrase: '词'.repeat(32),
    replyText: '回'.repeat(120),
    replyTrack: i === 0 ? 0 : (i + 100) % 3000,
    action: { type: 'none' },
  }))
  big.commands[1].replyTrack = 2999
  big.commands[2].replyTrack = 1
  big.wifi = { ssid: 'A'.repeat(32), password: 'p'.repeat(64) }
  big.productAccessKey = 'K'.repeat(256)
  big.hardware = { voiceUart: { rxPin: 48, txPin: 1, baud: 921600 }, mp3: { txPin: 2, volume: 0 }, bootTrack: 2999 }
  const r = validateConfig(big)
  assert.equal(r.ok, true, JSON.stringify(r.errors.slice(0, 5)))
  assert.equal(r.value.parkName.length, 24)
  assert.equal(r.value.commands[0].replyTrack, 0)

  // SSID 32 个 ASCII 合法；10 个汉字（30 字节）合法；11 个汉字（33 字节）不合法。
  expectValid((c) => { c.wifi.ssid = 'B'.repeat(32) })
  expectValid((c) => { c.wifi.ssid = '园'.repeat(10) })
  expectInvalid((c) => { c.wifi.ssid = '园'.repeat(11) }, 'wifi.ssid', /字节/)
  // 音量 0/30、启动曲目 1
  expectValid((c) => { c.hardware.mp3.volume = 30 })
  expectValid((c) => { c.hardware.bootTrack = 1 })
  expectValid((c) => { c.hardware.mp3.volume = 0 })

  // 每个波特率合法
  for (const baud of [9600, 115200, 230400, 460800, 921600]) {
    const v = expectValid((c) => { c.hardware.voiceUart.baud = baud })
    assert.equal(v.value.hardware.voiceUart.baud, baud)
  }
  // 除保留引脚外，0..48 每个 GPIO 都可作语音 UART rxPin
  const excluded = [0, 3, 19, 20, 45, 46]
  for (let p = 0; p <= 48; p++) {
    if (excluded.includes(p)) continue
    const v = expectValid((c) => {
      c.hardware.voiceUart.rxPin = p
      c.hardware.voiceUart.txPin = p === 17 ? 18 : 17
      c.hardware.mp3.txPin = p === 5 ? 6 : 5
    })
    assert.equal(v.value.hardware.voiceUart.rxPin, p)
  }

  // 全部合法速度与属性取值
  for (const speed of [0, 0.2, 0.4, 0.6, 0.8, 1.2, 1.4, 1.6, 1.8, -0.2, -0.4, -0.6, -0.8, -1.2, -1.4, -1.6, -1.8]) {
    const v = expectValid((c) => { c.commands[0].action = { type: 'onenet_desired', property: 'speed', value: speed } })
    assert.equal(v.value.commands[0].action.value, speed)
  }
  for (const identifier of ['stop', 'stand', 'calibrate']) {
    const v = expectValid((c) => { c.commands[1].action = { type: 'onenet_service', identifier } })
    assert.deepEqual(v.value.commands[1].action, { type: 'onenet_service', identifier })
  }
  for (const value of [0, 1]) {
    for (const property of ['led_on', 'magnet_on']) {
      const v = expectValid((c) => { c.commands[1].action = { type: 'onenet_desired', property, value } })
      assert.deepEqual(v.value.commands[1].action, { type: 'onenet_desired', property, value })
    }
  }
  for (const value of [0, 1, 255, 0x123456, 0xffffff]) {
    const v = expectValid((c) => { c.commands[1].action = { type: 'onenet_desired', property: 'led_color', value } })
    assert.deepEqual(v.value.commands[1].action, { type: 'onenet_desired', property: 'led_color', value })
  }
})

// ───────────────────────── 4. 校验：非法输入 ─────────────────────────

test('validateConfig：顶层文本 / target / schemaVersion / WiFi 非法', () => {
  const cases = [
    ['parkName 空', (c) => { c.parkName = '' }, 'parkName', /不能为空/],
    ['parkName 全空白', (c) => { c.parkName = '   ' }, 'parkName', /不能为空/],
    ['parkName 25 字', (c) => { c.parkName = '园'.repeat(25) }, 'parkName', /24/],
    ['parkName 换行', (c) => { c.parkName = '星语\n公园' }, 'parkName', /控制字符|换行/],
    ['parkName 制表符', (c) => { c.parkName = '星语\t公园' }, 'parkName', /控制字符|换行/],
    ['parkName NUL', (c) => { c.parkName = '星语\u0000公园' }, 'parkName', /控制字符|换行/],
    ['parkName 缺失', (c) => { delete c.parkName }, 'parkName', /必填/],
    ['parkName 非字符串', (c) => { c.parkName = 123 }, 'parkName', /字符串/],
    ['wakeWord 空', (c) => { c.wakeWord = '' }, 'wakeWord', /不能为空/],
    ['wakeWord 13 字', (c) => { c.wakeWord = '星'.repeat(13) }, 'wakeWord', /12/],
    ['wakeWord CR', (c) => { c.wakeWord = '小星\r小星' }, 'wakeWord', /控制字符|换行/],
    ['target 缺失', (c) => { delete c.target }, 'target', /必填/],
    ['target 未知', (c) => { c.target = 'esp8266' }, 'target', /不支持/],
    ['target 非字符串', (c) => { c.target = 42 }, 'target', /不支持/],
    ['schemaVersion 不支持', (c) => { c.schemaVersion = 2 }, 'schemaVersion', /版本/],
    ['wifi 非对象', (c) => { c.wifi = 'x' }, 'wifi', /对象/],
    ['ssid 33 ASCII', (c) => { c.wifi.ssid = 'a'.repeat(33) }, 'wifi.ssid', /32/],
    ['ssid 含换行', (c) => { c.wifi.ssid = 'par\nk' }, 'wifi.ssid', /控制字符|换行/],
    ['ssid 非字符串', (c) => { c.wifi.ssid = 5 }, 'wifi.ssid', /字符串/],
    ['password 65 字符', (c) => { c.wifi.password = 'p'.repeat(65) }, 'wifi.password', /64/],
    ['password 含换行', (c) => { c.wifi.password = 'pass\nword' }, 'wifi.password', /控制字符|换行/],
    ['password 非字符串', (c) => { c.wifi.password = 12345 }, 'wifi.password', /字符串/],
    ['productId 非字符串', (c) => { c.productId = 123 }, 'productId', /字符串/],
    ['productId 含空格', (c) => { c.productId = 'PID TEST' }, 'productId', /ASCII/],
    ['productId 含引号', (c) => { c.productId = 'PID"x' }, 'productId', /引号|反斜杠/],
    ['deviceName 含反斜杠', (c) => { c.deviceName = 'dev\\x' }, 'deviceName', /引号|反斜杠/],
    ['deviceName 含换行', (c) => { c.deviceName = 'dev\nx' }, 'deviceName', /ASCII/],
    ['productAccessKey 超长', (c) => { c.productAccessKey = 'K'.repeat(257) }, 'productAccessKey', /256/],
    ['productAccessKey 含空格', (c) => { c.productAccessKey = 'KEY abc' }, 'productAccessKey', /ASCII/],
    ['productAccessKey 非字符串', (c) => { c.productAccessKey = 123 }, 'productAccessKey', /字符串/],
  ]
  for (const [name, mut, p, re] of cases) {
    assert.doesNotThrow(() => expectInvalid(mut, p, re), name)
  }
})

test('validateConfig：GPIO / 波特率 / 音量 / 开机曲目非法', () => {
  const pinPaths = ['hardware.voiceUart.rxPin', 'hardware.voiceUart.txPin']
  for (const p of [19, 20, 0, 3, 45, 46]) {
    for (const pp of pinPaths) {
      expectInvalid((c) => {
        if (pp.endsWith('rxPin')) c.hardware.voiceUart.rxPin = p
        else c.hardware.voiceUart.txPin = p
      }, pp, new RegExp(`GPIO${p}`))
    }
    // mp3.txPin 同样拒绝保留引脚（且不与默认 18/17 冲突）
    expectInvalid((c) => { c.hardware.mp3.txPin = p }, 'hardware.mp3.txPin', new RegExp(`GPIO${p}`))
  }
  for (const bad of [-1, 49, 1.5, '18', null, undefined, NaN, 18.0001]) {
    expectInvalid((c) => { c.hardware.voiceUart.rxPin = bad }, 'hardware.voiceUart.rxPin', /GPIO|整数|范围/)
    expectInvalid((c) => { c.hardware.voiceUart.txPin = bad }, 'hardware.voiceUart.txPin', /GPIO|整数|范围/)
    expectInvalid((c) => { c.hardware.mp3.txPin = bad }, 'hardware.mp3.txPin', /GPIO|整数|范围/)
  }
  // rx == tx；mp3 与语音 UART 撞脚
  expectInvalid((c) => { c.hardware.voiceUart.txPin = 18 }, 'hardware.voiceUart', /不能相同/)
  expectInvalid((c) => { c.hardware.mp3.txPin = 18 }, 'hardware.mp3.txPin', /不能与 voiceUart/)
  expectInvalid((c) => { c.hardware.mp3.txPin = 17 }, 'hardware.mp3.txPin', /不能与 voiceUart/)
  for (const bad of [4800, 57600, 100000, '9600', null, undefined]) {
    expectInvalid((c) => { c.hardware.voiceUart.baud = bad }, 'hardware.voiceUart.baud', /9600|921600/)
  }
  for (const bad of [-1, 31, 1.5, '25', null, undefined]) {
    expectInvalid((c) => { c.hardware.mp3.volume = bad }, 'hardware.mp3.volume', /音量|整数|30/)
  }
  for (const bad of [0, 3000, 1.5, '1', null, undefined]) {
    expectInvalid((c) => { c.hardware.bootTrack = bad }, 'hardware.bootTrack', /bootTrack|整数|2999/)
  }
  // 整块缺失
  const noHw = validateConfig((() => { const c = defaultConfig(); delete c.hardware; return c })())
  assert.equal(noHw.ok, false)
  const hwPaths = new Set(noHw.errors.map((e) => e.path))
  assert.ok(hwPaths.has('hardware.voiceUart.rxPin'))
  assert.ok(hwPaths.has('hardware.mp3.volume'))
  assert.ok(hwPaths.has('hardware.bootTrack'))
  const noMp3 = errsOf((c) => { delete c.hardware.mp3 })
  assert.equal(noMp3.ok, false)
  assert.ok(noMp3.errors.some((e) => e.path === 'hardware.mp3.volume'))
})

test('validateConfig：prompts 非法（数量、重复 id、越界、超长、控制字符）', () => {
  expectInvalid((c) => { delete c.prompts }, 'prompts', /数组/)
  expectInvalid((c) => { c.prompts = 'x' }, 'prompts', /数组/)
  expectInvalid((c) => { c.prompts = [] }, 'prompts', /数量/)
  expectInvalid((c) => { c.prompts = Array.from({ length: 31 }, (_, i) => ({ id: i + 1, title: 't', text: 'x' })) }, 'prompts', /数量/)
  expectInvalid((c) => { c.prompts[0] = 'x' }, 'prompts[0]', /对象/)
  for (const bad of [0, -1, 3000, 1.5, '1', null, undefined]) {
    expectInvalid((c) => { c.prompts[0].id = bad }, 'prompts[0].id', /1\.\.2999|整数/)
  }
  expectInvalid((c) => { c.prompts[1].id = c.prompts[0].id }, 'prompts[1].id', /重复/)
  expectInvalid((c) => { c.prompts[0].title = '' }, 'prompts[0].title', /不能为空/)
  expectInvalid((c) => { c.prompts[0].title = '题'.repeat(25) }, 'prompts[0].title', /24/)
  expectInvalid((c) => { delete c.prompts[0].title }, 'prompts[0].title', /必填/)
  expectInvalid((c) => { c.prompts[0].title = '标\n题' }, 'prompts[0].title', /控制字符|换行/)
  expectInvalid((c) => { c.prompts[0].text = '' }, 'prompts[0].text', /不能为空/)
  expectInvalid((c) => { c.prompts[0].text = '文'.repeat(121) }, 'prompts[0].text', /120/)
  expectInvalid((c) => { c.prompts[0].text = '欢迎\r\n来到' }, 'prompts[0].text', /控制字符|换行/)
  expectInvalid((c) => { delete c.prompts[0].text }, 'prompts[0].text', /必填/)
  // 非 BMP 字符按码点计：120 个 emoji 合法，121 个不合法
  expectValid((c) => { c.prompts[0].text = '🌳'.repeat(120) })
  expectInvalid((c) => { c.prompts[0].text = '🌳'.repeat(121) }, 'prompts[0].text', /120/)
})

test('validateConfig：commands 非法（数量、id、文本、replyTrack、动作白名单与取值）', () => {
  expectInvalid((c) => { delete c.commands }, 'commands', /数组/)
  expectInvalid((c) => { c.commands = [] }, 'commands', /数量/)
  expectInvalid((c) => { c.commands = Array.from({ length: 41 }, (_, i) => ({ ...defaultConfig().commands[0], id: i + 1 })) }, 'commands', /数量/)
  expectInvalid((c) => { c.commands[0] = 42 }, 'commands[0]', /对象/)
  for (const bad of [0, -1, 256, 1.5, '1', null, undefined]) {
    expectInvalid((c) => { c.commands[0].id = bad }, 'commands[0].id', /1\.\.255|整数/)
  }
  expectInvalid((c) => { c.commands[1].id = c.commands[0].id }, 'commands[1].id', /重复/)
  expectInvalid((c) => { c.commands[0].phrase = '' }, 'commands[0].phrase', /不能为空/)
  expectInvalid((c) => { c.commands[0].phrase = '词'.repeat(33) }, 'commands[0].phrase', /32/)
  expectInvalid((c) => { c.commands[0].phrase = '向前\n走' }, 'commands[0].phrase', /控制字符|换行/)
  expectInvalid((c) => { delete c.commands[0].phrase }, 'commands[0].phrase', /必填/)
  expectInvalid((c) => { c.commands[0].replyText = '回'.repeat(121) }, 'commands[0].replyText', /120/)
  expectInvalid((c) => { c.commands[0].replyText = '好\r\n的' }, 'commands[0].replyText', /控制字符|换行/)
  expectInvalid((c) => { c.commands[0].replyText = 123 }, 'commands[0].replyText', /字符串/)
  for (const bad of [-1, 3000, 2.5, '2']) {
    expectInvalid((c) => { c.commands[0].replyTrack = bad }, 'commands[0].replyTrack', /replyTrack|0\.\.2999|整数/)
  }
  // replyText 可空/可省，replyTrack 可省（=0）
  const v = expectValid((c) => { c.commands[0].replyText = ''; delete c.commands[0].replyTrack; c.commands[1].replyText = undefined })
  assert.equal(v.value.commands[0].replyText, '')
  assert.equal(v.value.commands[0].replyTrack, 0)
  assert.equal(v.value.commands[1].replyText, '')

  // action
  expectInvalid((c) => { delete c.commands[0].action }, 'commands[0].action', /对象/)
  expectInvalid((c) => { c.commands[0].action = null }, 'commands[0].action', /对象/)
  expectInvalid((c) => { c.commands[0].action = 'none' }, 'commands[0].action', /对象/)
  expectInvalid((c) => { c.commands[0].action = { type: 'mqtt' } }, 'commands[0].action.type', /仅支持/)
  expectInvalid((c) => { c.commands[0].action = {} }, 'commands[0].action.type', /仅支持/)
  for (const bad of ['reset', 'STOP', 'stop ', '', 1, null, undefined]) {
    expectInvalid((c) => { c.commands[0].action = { type: 'onenet_service', identifier: bad } }, 'commands[0].action.identifier', /stop|stand|calibrate/)
  }
  for (const bad of ['buzzer', 'Speed', 'speed ', '', 1, null, undefined]) {
    expectInvalid((c) => { c.commands[0].action = { type: 'onenet_desired', property: bad, value: 1 } }, 'commands[0].action.property', /speed|led_on|led_color|magnet_on/)
  }
  for (const bad of [0.3, 0.25, -0.3, 0.1, 1, -1, 2, -2, 0.30000001, '0.2', null, undefined, NaN, Infinity]) {
    expectInvalid((c) => { c.commands[0].action = { type: 'onenet_desired', property: 'speed', value: bad } }, 'commands[0].action.value', /speed/)
  }
  for (const property of ['led_on', 'magnet_on']) {
    for (const bad of [2, -1, 0.5, true, '1', null, undefined]) {
      expectInvalid((c) => { c.commands[0].action = { type: 'onenet_desired', property, value: bad } }, 'commands[0].action.value', new RegExp(property))
    }
  }
  for (const bad of [-1, 0x1000000, 1.5, '255', null, undefined, NaN]) {
    expectInvalid((c) => { c.commands[0].action = { type: 'onenet_desired', property: 'led_color', value: bad } }, 'commands[0].action.value', /led_color|16777215/)
  }
})

test('validateConfig / generateVoiceProject：错误信息不回显密钥或密码', async (t) => {
  const outDir = await makeTmp(t)
  const cfg = defaultConfig()
  cfg.wifi.password = '  pw-' + SECRET_KEY + '\nX' // 内部换行 → 非法，且不得回显
  cfg.productAccessKey = SECRET_KEY + ' with space'
  cfg.productId = SECRET_KEY + '"'
  cfg.parkName = ''
  const r = validateConfig(cfg)
  assert.equal(r.ok, false)
  const dumped = JSON.stringify(r.errors) + JSON.stringify(r.warnings) + JSON.stringify(r.value)
  assert.equal(dumped.includes(SECRET_KEY), false, 'errors/warnings/value must never echo secret values')
  // 非法密钥只回退为空串，不保留、不回显
  assert.equal(r.value.productAccessKey, '')
  assert.equal(r.value.productId, '')
  assert.equal(r.value.wifi.password, '')
  const paths = r.errors.map((e) => e.path)
  assert.ok(paths.includes('wifi.password') && paths.includes('productAccessKey') && paths.includes('productId'))
  // generateVoiceProject 抛出的 Error.message 同样不得回显密钥
  await assert.rejects(generateVoiceProject(cfg, { outDir }), (e) => {
    assert.equal(e.code, 'VOICE_CONFIG_INVALID')
    assert.equal(e.message.includes(SECRET_KEY), false, 'Error.message must not echo secret values')
    assert.equal(e.message.includes('pw-'), false)
    assert.ok(e.errors.some((x) => x.path === 'wifi.password'))
    return true
  })
  assert.deepEqual(await readdir(outDir), [])
})

// ───────────────────────── 5. 生成：esp32s3-park ─────────────────────────

test('generateVoiceProject(esp32s3-park)：生成完整文件集、manifest 哈希/大小一致、不泄露 AccessKey', async (t) => {
  const outDir = await makeTmp(t)
  const cfg = withCreds()
  const res = await generateVoiceProject(cfg, { outDir, now: FIXED_NOW })
  assert.equal(res.target, 'esp32s3-park')
  assert.equal(res.flashable, true)
  // 未真实编译通过前不得声称 compile-verified。
  assert.equal(res.status, 'config-only')
  assert.ok(ARTIFACT_ID_RE.test(res.id), res.id)
  assert.ok(res.id.startsWith('park-20261226-093005-'))
  assert.equal(res.dir, path.join(outDir, res.id))
  assert.equal(res.manifestPath, path.join(res.dir, 'manifest.json'))

  const expected = [
    'README.md',
    'firmware/README.md',
    'firmware/platformio.ini',
    'firmware/src/dfplayer.cpp',
    'firmware/src/dfplayer.h',
    'firmware/src/main.cpp',
    'firmware/src/onenet_http.cpp',
    'firmware/src/onenet_http.h',
    'firmware/src/park_config.h',
    'manifest.json',
    'prompts.md',
  ]
  assert.deepEqual(await walkDir(res.dir), expected)

  const manifestText = await readFile(path.join(res.dir, 'manifest.json'), 'utf8')
  const manifest = await verifyManifest(res.dir)
  assert.deepEqual(JSON.parse(manifestText), manifest)
  assert.deepEqual(Object.keys(manifest).sort(), [
    'createdAt', 'files', 'flashable', 'id', 'notes', 'parkName', 'schemaVersion', 'status', 'target', 'targetName', 'warnings',
  ])
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.id, res.id)
  assert.equal(manifest.target, 'esp32s3-park')
  assert.equal(manifest.targetName, 'ESP32-S3 平衡机器狗语音桥接终端（已废弃占位）')
  assert.equal(manifest.parkName, '星语公园')
  assert.equal(manifest.createdAt, FIXED_NOW.toISOString())
  assert.equal(manifest.flashable, true)
  assert.equal(manifest.status, 'config-only')
  assert.deepEqual(manifest.warnings, [])
  assert.ok(Array.isArray(manifest.notes) && manifest.notes.length > 0)
  assert.ok(manifest.notes.some((n) => n.includes('待实测')))
  assert.ok(manifest.notes.some((n) => n.includes('PlatformIO') && n.includes('仅编译，未烧录') && n.endsWith('否')))
  assert.ok(manifest.notes.some((n) => n.includes('未完成真实编译验证') && n.includes('toolchain-xtensa-esp32s3')))

  // manifest 不含任何密钥/密码/凭据值，也不含凭据字段
  assert.equal(manifestText.includes(SECRET_KEY), false)
  assert.equal(manifestText.includes(TEST_PASSWORD), false)
  assert.equal(/"productAccessKey"|"accessKey"|"password"|"ssid"/i.test(manifestText), false)

  // 私密配置只应出现在 park_config.h
  const filesWithSecret = []
  for (const rel of expected) {
    if (rel === 'manifest.json') continue
    const text = await readFile(path.join(res.dir, ...rel.split('/')), 'utf8')
    if (text.includes(SECRET_KEY) || text.includes(TEST_PASSWORD)) filesWithSecret.push(rel)
  }
  assert.deepEqual(filesWithSecret, ['firmware/src/park_config.h'])

  // platformio.ini：固定平台版本、目标板、Arduino、零 lib_deps
  const ini = await readFile(path.join(res.dir, 'firmware/platformio.ini'), 'utf8')
  assert.match(ini, /espressif32@6\.5\.0/)
  assert.match(ini, /board\s*=\s*esp32-s3-devkitc-1/)
  assert.match(ini, /framework\s*=\s*arduino/)
  assert.equal(/^\s*lib_deps\s*=/m.test(ini), false, 'must not declare lib_deps')
  assert.equal(/^\s*lib_extra_dirs\s*=/m.test(ini), false)

  // 固件主程序/驱动不内嵌密钥；中文原文进入头文件
  const mainCpp = await readFile(path.join(res.dir, 'firmware/src/main.cpp'), 'utf8')
  assert.equal(mainCpp.includes(SECRET_KEY), false)
  assert.equal(mainCpp.includes(TEST_PASSWORD), false)
  assert.match(mainCpp, /PARK_COMMANDS/)
  assert.match(mainCpp, /PARK READY/)
  // 两个物模型端点由主程序传给 onenetPostJson()；onenet_http.cpp 只负责拼 URL、签名与 POST。
  assert.match(mainCpp, /\/thingmodel\/call-service/)
  assert.match(mainCpp, /\/thingmodel\/set-device-desired-property/)
  const onenetCpp = await readFile(path.join(res.dir, 'firmware/src/onenet_http.cpp'), 'utf8')
  assert.equal(onenetCpp.includes(SECRET_KEY), false)
  assert.match(onenetCpp, /mbedtls_md_hmac/)
  assert.match(onenetCpp, /mbedtls_base64_decode/)
  assert.match(onenetCpp, /mbedtls_base64_encode/)
  assert.match(onenetCpp, /iot-api\.heclouds\.com/)
  assert.match(onenetCpp, /2018-10-31/)

  // 根 README 与录音清单
  const readme = await readFile(path.join(res.dir, 'README.md'), 'utf8')
  // status 仍为 config-only：README 必须如实写“尚未编译验证”，不能声称已编译通过。
  assert.ok(readme.includes('尚未编译验证'))
  assert.equal(readme.includes('已用 PlatformIO 实际编译通过'), false)
  assert.ok(readme.includes('待实测'))
  assert.ok(readme.includes('不直接') || readme.includes('不包含 AccessKey') || readme.includes('不包含任何密钥') || readme.includes('不在此处展示'))
  const promptsMd = await readFile(path.join(res.dir, 'prompts.md'), 'utf8')
  assert.ok(promptsMd.includes('欢迎语'))
  assert.ok(promptsMd.includes('欢迎来到星语公园，需要帮助请呼叫小星。'))
  assert.ok(promptsMd.includes('mp3/0001.mp3'))
  assert.ok(promptsMd.includes('mp3/0002.mp3'))
  assert.ok(promptsMd.includes('「停一下」'))
  assert.ok(promptsMd.includes('好的，已发送急停。'))
  assert.ok(promptsMd.includes('mp3/0006.mp3'))
  assert.ok(promptsMd.includes('回到公园入口'))
  assert.ok(promptsMd.includes('mp3/0011.mp3'))
})

test('generateVoiceProject(esp32s3-park)：park_config.h 含完整命令表、正确类型与安全转义', async (t) => {
  const outDir = await makeTmp(t)
  const res = await generateVoiceProject(withCreds(), { outDir, now: FIXED_NOW })
  const h = await readFile(path.join(res.dir, 'firmware/src/park_config.h'), 'utf8')
  assert.ok(h.includes('#ifndef PARK_CONFIG_H'))
  assert.ok(h.includes('#define PARK_CONFIG_H'))
  assert.ok(h.includes('#endif  // PARK_CONFIG_H'))
  assert.ok(h.includes(`#define PARK_ONENET_ACCESS_KEY "${SECRET_KEY}"`))
  assert.ok(h.includes('#define PARK_ONENET_PRODUCT_ID "PID_TEST_01"'))
  assert.ok(h.includes('#define PARK_ONENET_DEVICE_NAME "park-car-01"'))
  assert.ok(h.includes('#define PARK_ONENET_CONFIGURED 1'))
  assert.ok(h.includes('#define PARK_WIFI_SSID "Park-Guest"'))
  assert.ok(h.includes(`#define PARK_WIFI_PASSWORD "${TEST_PASSWORD}"`))
  assert.ok(h.includes('#define PARK_WIFI_CONFIGURED 1'))
  assert.ok(h.includes('#define PARK_NAME "星语公园"'))
  assert.ok(h.includes('#define PARK_WAKE_WORD "小星小星"'))
  assert.ok(h.includes(`#define PARK_ID "${res.id}"`))
  assert.ok(h.includes('#define PARK_VOICE_UART_RX 18'))
  assert.ok(h.includes('#define PARK_VOICE_UART_TX 17'))
  assert.ok(h.includes('#define PARK_VOICE_UART_BAUD 9600'))
  assert.ok(h.includes('#define PARK_MP3_TX_PIN 5'))
  assert.ok(h.includes('#define PARK_MP3_VOLUME 25'))
  assert.ok(h.includes('#define PARK_BOOT_TRACK 1'))
  assert.ok(h.includes('static const ParkPromptDef PARK_PROMPTS[] = {'))
  assert.ok(h.includes('{1, "欢迎语", "欢迎来到星语公园，需要帮助请呼叫小星。"},'))
  assert.ok(h.includes('{11, "闭园提醒", "公园开放时间为早上六点到晚上九点，闭园前请有序离场。"},'))
  assert.ok(h.includes('static const ParkCommandDef PARK_COMMANDS[] = {'))
  // 动作：none / service / desired(speed 浮点) 的逐行编码
  assert.ok(h.includes('{1, "你好小星", "你好，我是公园向导小星。", 2, PARK_ACTION_NONE, "", 0, 0.0f},'))
  assert.ok(h.includes('{2, "停一下", "好的，已发送急停。", 3, PARK_ACTION_SERVICE, "stop", 1, 0.0f},'))
  assert.ok(h.includes('{3, "起立", "收到，小车准备起立。", 4, PARK_ACTION_SERVICE, "stand", 1, 0.0f},'))
  assert.ok(h.includes('{4, "向前走", "收到，小车向前移动。", 5, PARK_ACTION_DESIRED, "speed", 0, 0.2f},'))
  assert.ok(h.includes('{5, "回到公园入口", "好的，已发送停止。", 6, PARK_ACTION_DESIRED, "speed", 0, 0.0f},'))
  assert.ok(h.includes('static const uint16_t PARK_COMMAND_COUNT = (uint16_t)(sizeof(PARK_COMMANDS) / sizeof(PARK_COMMANDS[0]));'))
  assert.deepEqual(oddQuoteLines(h), [], 'every header line must have balanced string quotes')

  // 引号/反斜杠转义 + 整数型 desired 动作（led_on / led_color / magnet_on）+ 负速度 + calibrate
  const cfg = withCreds()
  cfg.parkName = '星语"测试"\\园'
  cfg.prompts[0] = { id: 1, title: '欢迎"语"', text: '没有换行，含引号"和反斜杠\\。' }
  cfg.commands = [
    { id: 7, phrase: '说"你好"\\走', replyText: '好"的"\\', replyTrack: 0, action: { type: 'none' } },
    { id: 8, phrase: '开灯', replyText: '', replyTrack: 0, action: { type: 'onenet_desired', property: 'led_on', value: 1 } },
    { id: 9, phrase: '变色', replyText: '看灯光', replyTrack: 12, action: { type: 'onenet_desired', property: 'led_color', value: 255 } },
    { id: 10, phrase: '后退', replyText: '后退', replyTrack: 13, action: { type: 'onenet_desired', property: 'speed', value: -0.8 } },
    { id: 11, phrase: '吸磁铁', replyText: '吸住', replyTrack: 14, action: { type: 'onenet_desired', property: 'magnet_on', value: 1 } },
    { id: 200, phrase: '校准', replyText: '校准中', replyTrack: 15, action: { type: 'onenet_service', identifier: 'calibrate' } },
  ]
  const res2 = await generateVoiceProject(cfg, { outDir, now: FIXED_NOW })
  const h2 = await readFile(path.join(res2.dir, 'firmware/src/park_config.h'), 'utf8')
  assert.ok(h2.includes('#define PARK_NAME "星语\\"测试\\"\\\\园"'))
  assert.ok(h2.includes('{1, "欢迎\\"语\\"", "没有换行，含引号\\"和反斜杠\\\\。"},'))
  assert.ok(h2.includes('{7, "说\\"你好\\"\\\\走", "好\\"的\\"\\\\", 0, PARK_ACTION_NONE, "", 0, 0.0f},'))
  assert.ok(h2.includes('{8, "开灯", "", 0, PARK_ACTION_DESIRED, "led_on", 1, 1.0f},'))
  assert.ok(h2.includes('{9, "变色", "看灯光", 12, PARK_ACTION_DESIRED, "led_color", 1, 255.0f},'))
  assert.ok(h2.includes('{10, "后退", "后退", 13, PARK_ACTION_DESIRED, "speed", 0, -0.8f},'))
  assert.ok(h2.includes('{11, "吸磁铁", "吸住", 14, PARK_ACTION_DESIRED, "magnet_on", 1, 1.0f},'))
  assert.ok(h2.includes('{200, "校准", "校准中", 15, PARK_ACTION_SERVICE, "calibrate", 1, 0.0f},'))
  assert.deepEqual(oddQuoteLines(h2), [], 'escaped header lines must keep balanced string quotes')

  // 渲染确定性：同一配置只随 id 变化（park_config.h 仅 id 注释行不同）
  const dirA = path.join(outDir, 'detA')
  const dirB = path.join(outDir, 'detB')
  const a = await generateVoiceProject(cfg, { outDir: dirA, now: FIXED_NOW, _makeSuffix: () => 'DET1' })
  const b = await generateVoiceProject(cfg, { outDir: dirB, now: FIXED_NOW, _makeSuffix: () => 'DET2' })
  const strip = (s) => s.split('\n').filter((l) => !l.includes('产物 id:') && !l.startsWith('#define PARK_ID ')).join('\n')
  assert.equal(strip(await readFile(path.join(a.dir, 'firmware/src/park_config.h'), 'utf8')), strip(await readFile(path.join(b.dir, 'firmware/src/park_config.h'), 'utf8')))
  for (const rel of ['firmware/src/main.cpp', 'firmware/src/dfplayer.cpp', 'firmware/src/dfplayer.h', 'firmware/src/onenet_http.cpp', 'firmware/src/onenet_http.h', 'firmware/platformio.ini']) {
    assert.equal(await readFile(path.join(a.dir, rel), 'utf8'), await readFile(path.join(b.dir, rel), 'utf8'), rel)
  }
})

test('generateVoiceProject(esp32s3-park)：空 WiFi/OneNET 仍生成，warning 记录且配置宏为 0', async (t) => {
  const outDir = await makeTmp(t)
  const cfg = defaultConfig()
  cfg.wifi.ssid = ''
  cfg.productId = 'PID_ONLY'
  const res = await generateVoiceProject(cfg, { outDir, now: FIXED_NOW })
  const manifest = await verifyManifest(res.dir)
  assert.ok(manifest.warnings.some((w) => w.includes('未配置 WiFi SSID')))
  assert.ok(manifest.warnings.some((w) => w.includes('OneNET 凭据不完整') && w.includes('productAccessKey')))
  assert.deepEqual(manifest.warnings, validateConfig(cfg).warnings)
  const h = await readFile(path.join(res.dir, 'firmware/src/park_config.h'), 'utf8')
  assert.ok(h.includes('#define PARK_WIFI_CONFIGURED 0'))
  assert.ok(h.includes('#define PARK_ONENET_CONFIGURED 0'))
  assert.ok(h.includes('#define PARK_WIFI_SSID ""'))
  assert.ok(h.includes('#define PARK_WIFI_PASSWORD ""'))
  assert.ok(h.includes('#define PARK_ONENET_ACCESS_KEY ""'))
  // 未配置 OneNET 时，firmware README 仍保留说明；根 README 标记“凭据不完整”
  const rootReadme = await readFile(path.join(res.dir, 'README.md'), 'utf8')
  assert.ok(rootReadme.includes('凭据不完整'))
  assert.ok(rootReadme.includes('未配置 SSID'))
})

// ───────────────────────── 6. 生成：id、路径安全、不覆盖 ─────────────────────────

test('generateVoiceProject：两次生成 id 不同；已有目录绝不覆盖；后缀非法/冲突时报错', async (t) => {
  const outDir = await makeTmp(t)
  const a = await generateVoiceProject(withCreds(), { outDir, now: FIXED_NOW })
  const b = await generateVoiceProject(withCreds(), { outDir, now: FIXED_NOW })
  assert.notEqual(a.id, b.id)
  assert.ok(ARTIFACT_ID_RE.test(a.id) && ARTIFACT_ID_RE.test(b.id))
  assert.equal(path.dirname(a.dir), outDir)
  assert.equal(path.dirname(b.dir), outDir)
  await verifyManifest(a.dir)
  await verifyManifest(b.dir)

  // 预置同名目录：本轮后缀撞车后应改用下一个后缀，原目录内容保持不变
  const takenId = 'park-20261226-093005-AAAA'
  const takenDir = path.join(outDir, takenId)
  await mkdir(takenDir)
  await writeFile(path.join(takenDir, 'sentinel.txt'), 'do-not-touch', 'utf8')
  const seq = ['AAAA', 'BBBB']
  const c = await generateVoiceProject(withCreds(), { outDir, now: FIXED_NOW, _makeSuffix: () => seq.shift() ?? 'CCCC' })
  assert.equal(c.id, 'park-20261226-093005-BBBB')
  assert.equal(await readFile(path.join(takenDir, 'sentinel.txt'), 'utf8'), 'do-not-touch')
  assert.deepEqual((await readdir(takenDir)).sort(), ['sentinel.txt'])

  // 后缀持续冲突：报 VOICE_ID_COLLISION，原目录不受影响，也不产生半成品
  const before = (await readdir(outDir)).sort()
  await assert.rejects(
    generateVoiceProject(withCreds(), { outDir, now: FIXED_NOW, _makeSuffix: () => 'AAAA' }),
    (e) => e.code === 'VOICE_ID_COLLISION',
  )
  assert.deepEqual((await readdir(outDir)).sort(), before)
  assert.equal(await readFile(path.join(takenDir, 'sentinel.txt'), 'utf8'), 'do-not-touch')

  // 非法后缀（含路径穿越尝试）被拒绝，且不会写出 outDir 之外
  for (const evil of ['../x', 'ab-c', 'abc', 'abcde', '', 'a/b/']) {
    await assert.rejects(
      generateVoiceProject(withCreds(), { outDir, now: FIXED_NOW, _makeSuffix: () => evil }),
      (e) => e.code === 'VOICE_BAD_SUFFIX',
      evil,
    )
  }
  assert.deepEqual((await readdir(outDir)).sort(), before)
  await assert.rejects(access(path.join(outDir, '..', 'x')))
})

test('路径安全：ARTIFACT_ID_RE / isSafeArtifactPath / DEFAULT_GENERATED_DIR', () => {
  assert.ok(ARTIFACT_ID_RE.test('park-20261226-093005-a1B2'))
  assert.ok(ARTIFACT_ID_RE.test('park-20261226-093005-ZZZZ'))
  for (const bad of ['park-20261226-093005-abc', 'park-20261226-093005-abcde', 'park-20261226-093005-ab-cd', '../park-20261226-093005-abcd', 'park-20261226-093005-ab/d', '', 'park-20261226-093005-abc\n']) {
    assert.equal(ARTIFACT_ID_RE.test(bad), false, bad)
  }
  for (const good of ['manifest.json', 'prompts.md', 'README.md', 'firmware/src/main.cpp', 'su03t/command_table.json', 'a/b-c_d.e']) {
    assert.equal(isSafeArtifactPath(good), true, good)
  }
  for (const bad of ['', '/etc/passwd', '../x', 'a/../b', 'a/./b', 'a//b', 'a\\b', 'a b', 'a\0b', './a', 'a/', '中文.md']) {
    assert.equal(isSafeArtifactPath(bad), false, JSON.stringify(bad))
  }
  assert.equal(DEFAULT_GENERATED_DIR, path.resolve(WEB_ROOT, 'generated'))
  // 默认目录是 <web root>/generated（相对 voice/index.mjs 的上一级解析），不是 voice/generated
  const voiceDir = path.dirname(fileURLToPath(new URL('../voice/index.mjs', import.meta.url)))
  assert.equal(voiceDir, path.join(WEB_ROOT, 'voice'))
  assert.equal(DEFAULT_GENERATED_DIR, path.resolve(voiceDir, '..', 'generated'))
  assert.equal(path.basename(DEFAULT_GENERATED_DIR), 'generated')
  assert.equal(path.dirname(DEFAULT_GENERATED_DIR), WEB_ROOT)
})

test('generateVoiceProject：校验失败抛带 .errors 的 Error，不创建目录；非法 now 抛 TypeError', async (t) => {
  const outDir = await makeTmp(t)
  const never = path.join(outDir, 'never-created')
  const cfg = defaultConfig()
  cfg.commands[0].action = { type: 'onenet_desired', property: 'speed', value: 0.3 }
  cfg.parkName = ''
  await assert.rejects(
    generateVoiceProject(cfg, { outDir: never }),
    (e) => {
      assert.ok(e instanceof Error)
      assert.equal(e.code, 'VOICE_CONFIG_INVALID')
      assert.ok(Array.isArray(e.errors) && e.errors.length >= 2)
      assert.ok(e.errors.some((x) => x.path === 'parkName'))
      assert.ok(e.errors.some((x) => x.path === 'commands[0].action.value'))
      return true
    },
  )
  await assert.rejects(stat(never), (e) => e.code === 'ENOENT')
  await assert.rejects(generateVoiceProject(null, { outDir: never }), (e) => e.code === 'VOICE_CONFIG_INVALID')

  for (const badNow of [new Date('x'), '2026-12-26', 12345, null]) {
    await assert.rejects(generateVoiceProject(withCreds(), { outDir, now: badNow }), TypeError)
  }
  assert.deepEqual(await readdir(outDir), [])
})

test('generateVoiceProject：异常 parkName / 含空格与中文的 outDir 都不会逃出 outDir', async (t) => {
  const root = await makeTmp(t)
  const outDir = path.join(root, '产物 目录', 'with space')
  const cfg = withCreds()
  cfg.parkName = '../../etc/passwd'
  const res = await generateVoiceProject(cfg, { outDir, now: FIXED_NOW })
  assert.ok(ARTIFACT_ID_RE.test(res.id))
  assert.equal(path.dirname(res.dir), outDir)
  assert.ok(res.dir.startsWith(outDir + path.sep))
  const manifest = await verifyManifest(res.dir)
  assert.equal(manifest.parkName, '../../etc/passwd')
  assert.equal(await readFile(path.join(res.dir, 'README.md'), 'utf8').then((s) => s.includes('../../etc/passwd')), true)
  // prompts.md 的曲目表不应把 parkName 当作路径
  const entries = (await readdir(outDir)).sort()
  assert.deepEqual(entries, [res.id])
})

test('generateVoiceProject：写入失败（只读 outDir）时报错且不留半成品', async (t) => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return
  const root = await makeTmp(t)
  const ro = path.join(root, 'readonly')
  await mkdir(ro)
  await chmod(ro, 0o555)
  try {
    await assert.rejects(generateVoiceProject(withCreds(), { outDir: ro, now: FIXED_NOW, _makeSuffix: () => 'RO01' }))
    assert.deepEqual(await readdir(ro), [])
  } finally {
    await chmod(ro, 0o755)
  }
})

// ───────────────────────── 7. 生成：su03t 配置包 ─────────────────────────

test('generateVoiceProject(su03t)：config-only 配置包，文件集/清单/不含密钥', async (t) => {
  const outDir = await makeTmp(t)
  const cfg = withCreds()
  cfg.target = 'su03t'
  const res = await generateVoiceProject(cfg, { outDir, now: FIXED_NOW })
  assert.equal(res.target, 'su03t')
  assert.equal(res.flashable, false)
  assert.equal(res.status, 'config-only')
  assert.ok(ARTIFACT_ID_RE.test(res.id))
  assert.equal(res.dir, path.join(outDir, res.id))

  const expected = [
    'README.md',
    'manifest.json',
    'prompts.md',
    'su03t/command_table.json',
    'su03t/park_command_ids.h',
    'su03t/uart_protocol.md',
  ]
  assert.deepEqual(await walkDir(res.dir), expected)
  const manifestText = await readFile(path.join(res.dir, 'manifest.json'), 'utf8')
  const manifest = await verifyManifest(res.dir)
  assert.deepEqual(JSON.parse(manifestText), manifest)
  assert.equal(manifest.flashable, false)
  assert.equal(manifest.status, 'config-only')
  assert.equal(manifest.target, 'su03t')
  assert.equal(manifest.targetName, 'SU-03T 通用配置包')
  assert.equal(manifest.createdAt, FIXED_NOW.toISOString())
  assert.ok(manifest.notes.length > 0)
  assert.ok(manifest.notes.some((n) => n.includes('config-only') && n.includes('需在厂商平台导入/生成固件，本工具不直接烧录')))
  assert.ok(manifest.notes.some((n) => n.includes('启英泰伦') && n.includes('Unisound')))
  assert.equal(manifestText.includes(SECRET_KEY), false)
  assert.equal(manifestText.includes(TEST_PASSWORD), false)
  assert.equal(/"productAccessKey"|"accessKey"|"password"|"ssid"/i.test(manifestText), false)

  // 配置包任何文件都不包含 AccessKey / WiFi 密码
  for (const rel of expected) {
    const text = await readFile(path.join(res.dir, ...rel.split('/')), 'utf8')
    assert.equal(text.includes(SECRET_KEY), false, `secret leaked in ${rel}`)
  }

  // command_table.json
  const table = JSON.parse(await readFile(path.join(res.dir, 'su03t/command_table.json'), 'utf8'))
  assert.equal(table.schemaVersion, 1)
  assert.equal(table.target, 'su03t')
  assert.equal(table.flashable, false)
  assert.equal(table.status, 'config-only')
  assert.equal(table.parkName, '星语公园')
  assert.equal(table.wakeWord, '小星小星')
  assert.equal(table.bootTrack, 1)
  assert.ok(table.vendorNote.includes('需在厂商平台导入/生成固件，本工具不直接烧录'))
  assert.equal(table.commands.length, 5)
  assert.deepEqual(table.commands.map((c) => c.id), [1, 2, 3, 4, 5])
  assert.deepEqual(table.commands[0], {
    id: 1,
    phrase: '你好小星',
    replyText: '你好，我是公园向导小星。',
    replyTrack: 2,
    replyAudio: 'mp3/0002.mp3',
    action: { type: 'none' },
    uartFrame: { line: 'CMD:1\n', hex: '43 4D 44 3A 31 0A' },
  })
  assert.deepEqual(table.commands[1].action, { type: 'onenet_service', identifier: 'stop' })
  assert.deepEqual(table.commands[1].uartFrame, { line: 'CMD:2\n', hex: '43 4D 44 3A 32 0A' })
  assert.deepEqual(table.commands[2].action, { type: 'onenet_service', identifier: 'stand' })
  assert.deepEqual(table.commands[3].action, { type: 'onenet_desired', property: 'speed', value: 0.2 })
  assert.deepEqual(table.commands[3].uartFrame, { line: 'CMD:4\n', hex: '43 4D 44 3A 34 0A' })
  assert.deepEqual(table.commands[4].action, { type: 'onenet_desired', property: 'speed', value: 0 })
  assert.equal(table.prompts.length, 6)
  assert.deepEqual(table.prompts[0], { id: 1, track: 1, audio: 'mp3/0001.mp3', title: '欢迎语', text: '欢迎来到星语公园，需要帮助请呼叫小星。' })
  assert.equal(table.prompts[5].audio, 'mp3/0011.mp3')

  // park_command_ids.h
  const h = await readFile(path.join(res.dir, 'su03t/park_command_ids.h'), 'utf8')
  assert.ok(h.includes('#ifndef PARK_COMMAND_IDS_H'))
  assert.ok(h.includes('#define PARK_CMD_COUNT 5'))
  assert.ok(h.includes('#define PARK_CMD_ID_1 1'))
  assert.ok(h.includes('#define PARK_CMD_ID_5 5'))
  assert.ok(h.includes('#define PARK_BOOT_TRACK 1'))
  assert.ok(h.includes('#define PARK_PROMPT_TRACK_1 1'))
  assert.ok(h.includes('#define PARK_PROMPT_TRACK_11 11'))
  assert.ok(h.includes('#define PARK_NAME "星语公园"'))
  assert.ok(h.includes('#define PARK_WAKE_WORD "小星小星"'))
  assert.ok(h.includes('#define PARK_VOICE_UART_BAUD 9600'))
  assert.deepEqual(oddQuoteLines(h), [])

  // uart_protocol.md
  const md = await readFile(path.join(res.dir, 'su03t/uart_protocol.md'), 'utf8')
  assert.ok(md.includes('待实测'))
  assert.ok(md.includes('需在厂商平台导入/生成固件，本工具不直接烧录'))
  assert.ok(md.includes('CMD:1'))
  assert.ok(md.includes('43 4D 44 3A 31 0A'))
  assert.ok(md.includes('43 4D 44 3A 35 0A'))
  assert.ok(md.includes('identifier="stop"'))
  assert.ok(md.includes('identifier="stand"'))
  assert.ok(md.includes('params={"speed":0.2}'))
  assert.ok(md.includes('params={"speed":0}'))
  assert.ok(md.includes('9600 8N1'))

  // README + prompts.md
  const readme = await readFile(path.join(res.dir, 'README.md'), 'utf8')
  assert.ok(readme.includes('不直接烧录'))
  assert.ok(readme.includes('未在 SU-03T 厂商平台导入验证'))
  assert.ok(readme.includes('config-only'))
  const promptsMd = await readFile(path.join(res.dir, 'prompts.md'), 'utf8')
  assert.ok(promptsMd.includes('mp3/0001.mp3'))
  assert.ok(promptsMd.includes('「停一下」'))
})

test('generateVoiceProject(su03t)：desired 属性按整数/浮点分别格式化，replyTrack 0 不占曲目', async (t) => {
  const outDir = await makeTmp(t)
  const cfg = defaultConfig()
  cfg.target = 'su03t'
  cfg.commands = [
    { id: 10, phrase: '开灯', replyText: '', replyTrack: 0, action: { type: 'onenet_desired', property: 'led_on', value: 1 } },
    { id: 20, phrase: '变色', replyText: '看灯光', replyTrack: 0, action: { type: 'onenet_desired', property: 'led_color', value: 255 } },
    { id: 30, phrase: '吸磁铁', replyText: '好', replyTrack: 2999, action: { type: 'onenet_desired', property: 'magnet_on', value: 1 } },
    { id: 40, phrase: '校准', replyText: '校准中', replyTrack: 0, action: { type: 'onenet_service', identifier: 'calibrate' } },
  ]
  const res = await generateVoiceProject(cfg, { outDir, now: FIXED_NOW })
  const manifest = await verifyManifest(res.dir)
  assert.equal(manifest.flashable, false)
  const table = JSON.parse(await readFile(path.join(res.dir, 'su03t/command_table.json'), 'utf8'))
  assert.deepEqual(table.commands.map((c) => c.id), [10, 20, 30, 40])
  assert.equal(table.commands[0].replyAudio, null)
  assert.deepEqual(table.commands[0].action, { type: 'onenet_desired', property: 'led_on', value: 1 })
  assert.deepEqual(table.commands[0].uartFrame, { line: 'CMD:10\n', hex: '43 4D 44 3A 31 30 0A' })
  assert.equal(table.commands[1].replyAudio, null)
  assert.deepEqual(table.commands[1].action, { type: 'onenet_desired', property: 'led_color', value: 255 })
  assert.equal(table.commands[2].replyAudio, 'mp3/2999.mp3')
  assert.deepEqual(table.commands[2].action, { type: 'onenet_desired', property: 'magnet_on', value: 1 })
  assert.deepEqual(table.commands[3].action, { type: 'onenet_service', identifier: 'calibrate' })
  assert.equal(table.commands[3].uartFrame.hex, '43 4D 44 3A 34 30 0A')

  const md = await readFile(path.join(res.dir, 'su03t/uart_protocol.md'), 'utf8')
  assert.ok(md.includes('params={"led_on":1}'))
  assert.ok(md.includes('params={"led_color":255}'))
  assert.ok(md.includes('params={"magnet_on":1}'))
  assert.ok(md.includes('identifier="calibrate"'))
  assert.ok(md.includes('params={}'))
  const h = await readFile(path.join(res.dir, 'su03t/park_command_ids.h'), 'utf8')
  assert.ok(h.includes('#define PARK_CMD_ID_10 10'))
  assert.ok(h.includes('#define PARK_CMD_ID_40 40'))
  assert.ok(h.includes('#define PARK_CMD_COUNT 4'))
  assert.deepEqual(oddQuoteLines(h), [])
  // 曲目 2999 出现在录音清单里；replyTrack 0 的命令不产生曲目
  const promptsMd = await readFile(path.join(res.dir, 'prompts.md'), 'utf8')
  assert.ok(promptsMd.includes('mp3/2999.mp3'))
  assert.ok(promptsMd.includes('「吸磁铁」'))
  assert.ok(promptsMd.includes('mp3/0011.mp3'))
})
