/**
 * @file schema.mjs
 * @brief 平衡机器狗语音模块配置：默认值、目标清单、校验与归一化。
 *
 * 设计约定：
 * - 校验失败的信息只描述规则，不回显字段值（避免 WiFi 密码 / AccessKey 进入错误日志）。
 * - 字符串先 trim 首尾空白，再拒绝任何控制字符（含换行、制表、U+2028/2029）与孤立代理项。
 * - 长度按 Unicode 码点计；wifi.ssid 额外按 UTF-8 字节限制（802.11 SSID 上限 32 字节）。
 * - 全部校验通过时 value 为完整归一化配置（只含 schema 字段，action 只含规定字段）。
 */

export const SCHEMA_VERSION = 1

/** 目标清单。status 必须如实反映验证程度：只有真正编译过生成工程才能写 compile-verified。 */
const TARGETS = [
  {
    id: 'esp32s3-park',
    name: 'ESP32-S3 平衡机器狗语音桥接终端（已废弃占位）',
    description:
      '生成完整 PlatformIO（Arduino）工程：ESP32-S3 经 UART 读取识别模块命令号，DFPlayer Mini 播报，用 HTTPS 调 OneNET 物模型控制小车。',
    flashable: true,
    // 2026-12-26 本机实测：espressif32@6.5.0 + Arduino 2.0.14 需要 toolchain-xtensa-esp32s3 8.4.0+2021r2-patch5（约 66MB），
    // 本机只装了 ESP-IDF 用的 12.2.0，pio 联网补装约 20–40KB/s 被中止 → 尚无成功编译记录，保持 config-only。
    status: 'config-only',
    flashNote:
      '可用 PlatformIO 编译并烧录到 ESP32-S3（espressif32@6.5.0 / Arduino）；真实语音底板型号与串口协议未验证，属假定。',
  },
  {
    id: 'su03t',
    name: 'SU-03T 通用配置包',
    description:
      '输出厂商可导入的命令表 JSON、UART 帧表、C 命令号头文件与录音清单，供在启英泰伦 / Unisound（SmartPi）厂商平台生成 SU-03T 固件。',
    flashable: false,
    status: 'config-only',
    flashNote: '需在厂商平台导入/生成固件，本工具不直接烧录。',
  },
]

/** @returns {{id:string,name:string,description:string,flashable:boolean,status:string,flashNote:string}[]} */
export function listTargets() {
  return TARGETS.map((t) => ({ ...t }))
}

/** @returns {object|undefined} 内部使用：取目标元数据副本 */
export function getTargetMeta(id) {
  const t = TARGETS.find((x) => x.id === id)
  return t ? { ...t } : undefined
}

export const LIMITS = Object.freeze({
  parkName: 24,
  wakeWord: 12,
  ssid: 32,
  ssidBytes: 32,
  password: 64,
  productId: 64,
  deviceName: 64,
  accessKey: 256,
  promptsMin: 1,
  promptsMax: 30,
  promptTitleMax: 24,
  promptTextMax: 120,
  commandsMin: 1,
  commandsMax: 40,
  phraseMax: 32,
  replyTextMax: 120,
  replyTrackMax: 2999,
  trackMax: 2999,
  volumeMax: 30,
  commandIdMax: 255,
})

/** ESP32-S3 上不可选作外设 UART 的 GPIO：0/3/45/46 为 strapping，19/20 为原生 USB。 */
export const PIN_EXCLUDED = Object.freeze([0, 3, 19, 20, 45, 46])
const PIN_EXCLUDED_REASON = Object.freeze({
  0: 'strapping 引脚',
  3: 'strapping 引脚',
  19: 'USB D-（原生 USB）',
  20: 'USB D+（原生 USB）',
  45: 'strapping 引脚（VDD_SPI）',
  46: 'strapping 引脚',
})
/** 默认作为 Serial0 日志口的引脚，只告警不禁止。 */
const PIN_LOG_WARN = Object.freeze([43, 44])

export const BAUD_RATES = Object.freeze([9600, 115200, 230400, 460800, 921600])
export const SPEED_MAGNITUDES = Object.freeze([0, 0.2, 0.4, 0.6, 0.8, 1.2, 1.4, 1.6, 1.8])
export const ONENET_SERVICES = Object.freeze(['stop', 'stand', 'calibrate'])
export const DESIRED_PROPERTIES = Object.freeze(['speed', 'led_on', 'led_color', 'magnet_on'])
export const LED_COLOR_MAX = 0xffffff

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const VISIBLE_ASCII_RE = /^[\x21-\x7e]+$/
const NO_QUOTE_BACKSLASH_RE = /^[^"\\]+$/

/**
 * 旧自研占位预设（已废弃，仅供 voice.test.mjs 回归旧生成器）。
 * 当前产品的网页默认值见 robotDogDefaults()；两者字段名沿用 parkName 仅为兼容旧接口。
 */
export function defaultConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    parkName: '星语公园',
    target: 'esp32s3-park',
    wakeWord: '小星小星',
    wifi: { ssid: '', password: '' },
    productId: '',
    deviceName: '',
    productAccessKey: '',
    hardware: {
      voiceUart: { rxPin: 18, txPin: 17, baud: 9600 },
      mp3: { txPin: 5, volume: 25 },
      bootTrack: 1,
    },
    // 曲目 1 = 开机欢迎语；命令回复占用 2..6；提示音占用 7..11。互不冲突。
    prompts: [
      { id: 1, title: '欢迎语', text: '欢迎来到星语公园，需要帮助请呼叫小星。' },
      { id: 7, title: '游园须知', text: '请爱护花草树木，不要攀折花枝，垃圾请投入分类垃圾桶。' },
      { id: 8, title: '路线指引', text: '沿主路一直向前走，看到岔路口左转就能到达观景台。' },
      { id: 9, title: '安全提示', text: '请看管好随身物品和同行的小朋友，临水区域请勿追逐打闹。' },
      { id: 10, title: '服务求助', text: '如需帮助请呼叫小星，或前往南门游客服务中心。' },
      { id: 11, title: '闭园提醒', text: '公园开放时间为早上六点到晚上九点，闭园前请有序离场。' },
    ],
    commands: [
      { id: 1, phrase: '你好小星', replyText: '你好，我是公园向导小星。', replyTrack: 2, action: { type: 'none' } },
      {
        id: 2,
        phrase: '停一下',
        replyText: '好的，已发送急停。',
        replyTrack: 3,
        action: { type: 'onenet_service', identifier: 'stop' },
      },
      {
        id: 3,
        phrase: '起立',
        replyText: '收到，小车准备起立。',
        replyTrack: 4,
        action: { type: 'onenet_service', identifier: 'stand' },
      },
      {
        id: 4,
        phrase: '向前走',
        replyText: '收到，小车向前移动。',
        replyTrack: 5,
        action: { type: 'onenet_desired', property: 'speed', value: 0.2 },
      },
      {
        id: 5,
        phrase: '回到公园入口',
        replyText: '好的，已发送停止。',
        replyTrack: 6,
        action: { type: 'onenet_desired', property: 'speed', value: 0 },
      },
    ],
  }
}

/**
 * 平衡机器狗网页默认语音配置。
 * 命令、回复与 2026-12-27 在智能公元平台保存并回读的版本一致；纯离线问答，不含运动控制或串口输出。
 * id 是本地填写清单的行号，平台实际命令编号/固件输出以智能公元为准。
 */
export function robotDogDefaults() {
  return {
    schemaVersion: SCHEMA_VERSION,
    parkName: '平衡机器狗',
    target: 'esp32s3-park',
    wakeWord: '你好小星',
    wifi: { ssid: '', password: '' },
    productId: '',
    deviceName: '',
    productAccessKey: '',
    hardware: {
      voiceUart: { rxPin: 18, txPin: 17, baud: 9600 },
      mp3: { txPin: 5, volume: 25 },
      bootTrack: 1,
    },
    prompts: [
      { id: 20, title: '开机播报', text: '平衡机器狗小星启动完成，随时待命。' },
      { id: 21, title: '唤醒回复一', text: '汪，我在，小星随时待命。' },
      { id: 22, title: '唤醒回复二', text: '你好，我是平衡机器狗小星。' },
      { id: 23, title: '唤醒回复三', text: '我在，想和小星聊点什么？' },
      { id: 24, title: '超时退出回复', text: '小星先休息了，需要我时再叫小星。' },
      { id: 25, title: '退出回复', text: '好的，小星先休息，再见。' },
    ],
    commands: [
      { id: 1, phrase: '打个招呼|跟我打个招呼', replyText: '汪！你好呀，我是平衡机器狗小星。', replyTrack: 0, action: { type: 'none' } },
      { id: 2, phrase: '你是谁|你叫什么名字|你的名字是什么', replyText: '我叫小星，是一台平衡轮腿机器狗。', replyTrack: 0, action: { type: 'none' } },
      { id: 3, phrase: '你能做什么|你有什么本领|你会干什么', replyText: '我的身体能两轮平衡行走和转向，还能陪你聊天。', replyTrack: 0, action: { type: 'none' } },
      { id: 4, phrase: '你现在能控制小车吗|你怎么不动', replyText: '现在还不能。我只接入了离线语音模块，还没有连接机器狗的运动控制板。', replyTrack: 0, action: { type: 'none' } },
      { id: 5, phrase: '你是怎么保持平衡的|平衡原理是什么', replyText: '我会让轮子前后调整重心，像人站稳一样不断修正姿态。', replyTrack: 0, action: { type: 'none' } },
      { id: 6, phrase: '怎么充电|没电了怎么办', replyText: '请先停止运行并断开电源，再按硬件说明为电池充电。', replyTrack: 0, action: { type: 'none' } },
      { id: 7, phrase: '要注意安全吗|安全提示是什么', replyText: '运行时请远离转动部件，不要伸手碰到轮子和腿，也不要强行扳动身体。', replyTrack: 0, action: { type: 'none' } },
      { id: 8, phrase: '你真棒|你真可爱', replyText: '谢谢夸奖，我会继续稳稳地陪着你。', replyTrack: 0, action: { type: 'none' } },
      { id: 9, phrase: '再见|拜拜|下次见', replyText: '再见，记得再来找小星玩。', replyTrack: 0, action: { type: 'none' } },
    ],
    voiceLines: {
      wakeReplies: ['汪，我在，小星随时待命。', '你好，我是平衡机器狗小星。', '我在，想和小星聊点什么？'],
      bootAnnouncement: { enabled: true, text: '平衡机器狗小星启动完成，随时待命。', timeoutSec: 10 },
      timeoutExitReply: '小星先休息了，需要我时再叫小星。',
      exitCommands: '小星休息|先休息吧',
      exitReply: '好的，小星先休息，再见。',
    },
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function cpLen(s) {
  let n = 0
  for (const _ of s) n++
  return n
}

function isWellFormed(s) {
  return typeof s.isWellFormed === 'function' ? s.isWellFormed() : true
}

/** 对 speed 做容差匹配，把 -0 归一为 0；不合法返回 null。 */
export function canonicalSpeed(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const a = Math.abs(v)
  for (const mag of SPEED_MAGNITUDES) {
    if (Math.abs(a - mag) < 1e-9) return mag === 0 ? 0 : v < 0 ? -mag : mag
  }
  return null
}

/**
 * 读取并校验一个文本字段。返回归一化字符串；失败时压入 errors 并返回 fallback。
 * @param {'required'|'optional'} mode required=true 时 undefined/null 报错；optional 时视为空串
 */
function readText(raw, path, { label, min, max, maxBytes, required = true, err, fallback = '' }) {
  if (raw === undefined || raw === null) {
    if (required) err(path, `${label}必填`)
    return fallback
  }
  if (typeof raw !== 'string') {
    err(path, `${label}必须是字符串`)
    return fallback
  }
  if (!isWellFormed(raw)) {
    err(path, `${label}包含无效的 Unicode 字符`)
    return fallback
  }
  const s = raw.trim()
  if (CONTROL_RE.test(s)) {
    err(path, `${label}不能包含控制字符或换行`)
    return fallback
  }
  const len = cpLen(s)
  if (len < min) {
    err(path, len === 0 ? `${label}不能为空` : `${label}长度不能少于 ${min} 个字符`)
    return fallback
  }
  if (len > max) {
    err(path, `${label}长度不能超过 ${max} 个字符`)
    return fallback
  }
  if (maxBytes !== undefined && Buffer.byteLength(s, 'utf8') > maxBytes) {
    err(path, `${label}的 UTF-8 字节长度不能超过 ${maxBytes}`)
    return fallback
  }
  return s
}

function readObj(raw, path, err) {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) {
    err(path, `${path} 必须是对象`)
    return {}
  }
  return raw
}

function checkPin(raw, path, label, err, fallback) {
  if (!Number.isInteger(raw)) {
    err(path, `${label} 必须是整数 GPIO 编号`)
    return fallback
  }
  if (raw < 0 || raw > 48) {
    err(path, `${label} 超出范围，必须是 0..48 的整数`)
    return fallback
  }
  if (PIN_EXCLUDED.includes(raw)) {
    err(path, `${label} 不能使用 GPIO${raw}（${PIN_EXCLUDED_REASON[raw] || '保留引脚'}）`)
    return fallback
  }
  return raw
}

function readInt(raw, path, { label, min, max }, err, fallback) {
  if (raw === undefined || raw === null) {
    err(path, `${label}必填`)
    return fallback
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    err(path, `${label}必须是整数`)
    return fallback
  }
  if (raw < min || raw > max) {
    err(path, `${label}必须在 ${min}..${max} 之间`)
    return fallback
  }
  return raw === 0 ? 0 : raw // 归一 -0
}

function normalizeAction(raw, path, err) {
  if (!isPlainObject(raw)) {
    err(path, 'action 必须是对象')
    return null
  }
  const type = raw.type
  if (type === 'none') return { type: 'none' }
  if (type === 'onenet_service') {
    if (typeof raw.identifier !== 'string' || !ONENET_SERVICES.includes(raw.identifier)) {
      err(`${path}.identifier`, `onenet_service.identifier 仅支持 ${ONENET_SERVICES.join('、')}`)
      return null
    }
    return { type: 'onenet_service', identifier: raw.identifier }
  }
  if (type === 'onenet_desired') {
    const prop = raw.property
    if (typeof prop !== 'string' || !DESIRED_PROPERTIES.includes(prop)) {
      err(`${path}.property`, `onenet_desired.property 仅支持 ${DESIRED_PROPERTIES.join('、')}`)
      return null
    }
    const value = raw.value
    if (prop === 'speed') {
      const canon = canonicalSpeed(value)
      if (canon === null) {
        err(`${path}.value`, 'speed 只能是 0、±0.2、±0.4、±0.6、±0.8、±1.2、±1.4、±1.6、±1.8')
        return null
      }
      return { type: 'onenet_desired', property: 'speed', value: canon }
    }
    if (prop === 'led_on' || prop === 'magnet_on') {
      if (value !== 0 && value !== 1) {
        err(`${path}.value`, `${prop} 只能是 0 或 1`)
        return null
      }
      return { type: 'onenet_desired', property: prop, value: value === 1 ? 1 : 0 }
    }
    // led_color
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > LED_COLOR_MAX) {
      err(`${path}.value`, `led_color 必须是 0..${LED_COLOR_MAX} 的整数（0xRRGGBB）`)
      return null
    }
    return { type: 'onenet_desired', property: 'led_color', value: value === 0 ? 0 : value }
  }
  err(`${path}.type`, 'action.type 仅支持 none、onenet_service、onenet_desired')
  return null
}

function buildWarnings(v) {
  const warnings = []
  if (v.wifi.ssid === '') {
    warnings.push('未配置 WiFi SSID：固件可编译，但不会联网。')
  } else if (v.wifi.password.length > 0 && cpLen(v.wifi.password) < 8) {
    warnings.push('WiFi 密码少于 8 个字符，可能无法通过 WPA 认证（开放网络请留空）。')
  }
  const missing = []
  if (v.productId === '') missing.push('productId')
  if (v.deviceName === '') missing.push('deviceName')
  if (v.productAccessKey === '') missing.push('productAccessKey')
  if (missing.length > 0) {
    warnings.push(`OneNET 凭据不完整（缺少 ${missing.join('、')}）：固件可编译，联网动作会跳过并记录“OneNET 未配置”。`)
  }
  const pins = [v.hardware.voiceUart.rxPin, v.hardware.voiceUart.txPin, v.hardware.mp3.txPin]
  for (const p of pins) {
    if (PIN_LOG_WARN.includes(p)) {
      warnings.push(`GPIO${p} 默认是 Serial0 日志口（USB 转串口），可能与日志输出冲突。`)
      break
    }
  }
  // 曲目撞车：同一曲目承载不同文案，录音时会互相覆盖。
  const trackTexts = new Map()
  const addTrack = (track, text, source) => {
    if (track < 1 || track > 2999) return
    if (!trackTexts.has(track)) trackTexts.set(track, new Map())
    const texts = trackTexts.get(track)
    if (!texts.has(text)) texts.set(text, source)
  }
  for (const p of v.prompts) addTrack(p.id, p.text, `提示音「${p.title}」`)
  for (const c of v.commands) {
    if (c.replyTrack > 0) addTrack(c.replyTrack, c.replyText, `命令「${c.phrase}」`)
  }
  for (const [track, texts] of trackTexts) {
    if (texts.size > 1) {
      warnings.push(`曲目 ${track} 被多条不同文本共用（${[...texts.values()].join('、')}），录音时只能选一条。`)
    }
  }
  return warnings
}

/**
 * 校验并归一化语音配置。从不抛出（对任意输入返回结构）。
 * @param {unknown} input
 * @returns {{ok:boolean, errors:{path:string,message:string}[], warnings:string[], value:object}}
 */
export function validateConfig(input) {
  const errors = []
  const err = (path, message) => {
    errors.push({ path, message })
  }
  const value = defaultConfig()
  value.schemaVersion = SCHEMA_VERSION

  if (!isPlainObject(input)) {
    err('', '配置必须是一个 JSON 对象')
    return { ok: false, errors, warnings: [], value }
  }
  if (input.schemaVersion !== undefined && input.schemaVersion !== SCHEMA_VERSION) {
    err('schemaVersion', `不支持的配置版本，当前仅支持 ${SCHEMA_VERSION}`)
  }

  // ---- 顶层文本 ----
  value.parkName = readText(input.parkName, 'parkName', {
    label: '产品名称',
    min: 1,
    max: LIMITS.parkName,
    err,
    fallback: value.parkName,
  })
  value.wakeWord = readText(input.wakeWord, 'wakeWord', {
    label: '唤醒词',
    min: 1,
    max: LIMITS.wakeWord,
    err,
    fallback: value.wakeWord,
  })

  // ---- target ----
  if (input.target === undefined) {
    err('target', `target 必填，可选：${TARGETS.map((t) => t.id).join('、')}`)
  } else if (typeof input.target !== 'string' || !TARGETS.some((t) => t.id === input.target)) {
    err('target', `不支持的 target，可选：${TARGETS.map((t) => t.id).join('、')}`)
  } else {
    value.target = input.target
  }

  // ---- wifi ----
  const wifiIn = readObj(input.wifi, 'wifi', err)
  value.wifi.ssid = readText(wifiIn.ssid, 'wifi.ssid', {
    label: 'WiFi SSID',
    min: 0,
    max: LIMITS.ssid,
    maxBytes: LIMITS.ssidBytes,
    required: false,
    err,
    fallback: '',
  })
  value.wifi.password = readText(wifiIn.password, 'wifi.password', {
    label: 'WiFi 密码',
    min: 0,
    max: LIMITS.password,
    required: false,
    err,
    fallback: '',
  })

  // ---- OneNET 凭据（可空；非空时限定可见 ASCII，且不含引号/反斜杠，避免破坏 JSON 与 C 字面量）----
  const readCredential = (raw, path, label, max, forbidQuote) => {
    if (raw === undefined || raw === null) return ''
    if (typeof raw !== 'string') {
      err(path, `${label}必须是字符串`)
      return ''
    }
    if (raw === '') return ''
    if (!VISIBLE_ASCII_RE.test(raw) || cpLen(raw) > max) {
      err(path, `${label}只能是 1..${max} 个可见 ASCII 字符（不含空格和控制字符）`)
      return ''
    }
    if (forbidQuote && !NO_QUOTE_BACKSLASH_RE.test(raw)) {
      err(path, `${label}不能包含双引号或反斜杠`)
      return ''
    }
    return raw
  }
  value.productId = readCredential(input.productId, 'productId', 'productId', LIMITS.productId, true)
  value.deviceName = readCredential(input.deviceName, 'deviceName', 'deviceName', LIMITS.deviceName, true)
  value.productAccessKey = readCredential(
    input.productAccessKey,
    'productAccessKey',
    'productAccessKey',
    LIMITS.accessKey,
    false,
  )

  // ---- hardware ----
  const hwIn = readObj(input.hardware, 'hardware', err)
  const uartIn = readObj(hwIn.voiceUart, 'hardware.voiceUart', err)
  const mp3In = readObj(hwIn.mp3, 'hardware.mp3', err)

  value.hardware.voiceUart.rxPin = checkPin(uartIn.rxPin, 'hardware.voiceUart.rxPin', 'voiceUart.rxPin', err, 18)
  value.hardware.voiceUart.txPin = checkPin(uartIn.txPin, 'hardware.voiceUart.txPin', 'voiceUart.txPin', err, 17)
  if (
    Number.isInteger(uartIn.rxPin) &&
    uartIn.rxPin === uartIn.txPin &&
    !PIN_EXCLUDED.includes(uartIn.rxPin)
  ) {
    err('hardware.voiceUart', 'voiceUart 的 rxPin 和 txPin 不能相同')
  }
  if (!BAUD_RATES.includes(uartIn.baud)) {
    err('hardware.voiceUart.baud', `voiceUart.baud 仅支持 ${BAUD_RATES.join('、')}`)
  } else {
    value.hardware.voiceUart.baud = uartIn.baud
  }

  value.hardware.mp3.txPin = checkPin(mp3In.txPin, 'hardware.mp3.txPin', 'mp3.txPin', err, 5)
  if (Number.isInteger(mp3In.txPin)) {
    if (mp3In.txPin === uartIn.rxPin || mp3In.txPin === uartIn.txPin) {
      if (!PIN_EXCLUDED.includes(mp3In.txPin)) err('hardware.mp3.txPin', 'mp3.txPin 不能与 voiceUart 的 rxPin/txPin 相同')
    }
  }
  value.hardware.mp3.volume = readInt(
    mp3In.volume,
    'hardware.mp3.volume',
    { label: 'mp3.volume 音量', min: 0, max: LIMITS.volumeMax },
    err,
    25,
  )
  value.hardware.bootTrack = readInt(
    hwIn.bootTrack,
    'hardware.bootTrack',
    { label: 'bootTrack 开机曲目', min: 1, max: LIMITS.trackMax },
    err,
    1,
  )

  // ---- prompts ----
  const promptsOut = []
  if (!Array.isArray(input.prompts)) {
    err('prompts', `prompts 必须是数组（${LIMITS.promptsMin}..${LIMITS.promptsMax} 条）`)
  } else {
    if (input.prompts.length < LIMITS.promptsMin || input.prompts.length > LIMITS.promptsMax) {
      err('prompts', `prompts 数量必须在 ${LIMITS.promptsMin}..${LIMITS.promptsMax} 之间`)
    }
    const seen = new Set()
    input.prompts.forEach((p, i) => {
      const base = `prompts[${i}]`
      if (!isPlainObject(p)) {
        err(base, '提示音条目必须是对象')
        return
      }
      let id = null
      if (!Number.isInteger(p.id) || p.id < 1 || p.id > LIMITS.trackMax) {
        err(`${base}.id`, `id 必须是 1..${LIMITS.trackMax} 的整数（曲目号）`)
      } else if (seen.has(p.id)) {
        err(`${base}.id`, `id 重复：曲目 ${p.id} 已在前面的提示音中使用`)
      } else {
        seen.add(p.id)
        id = p.id
      }
      const title = readText(p.title, `${base}.title`, {
        label: '提示音标题',
        min: 1,
        max: LIMITS.promptTitleMax,
        err,
        fallback: '',
      })
      const text = readText(p.text, `${base}.text`, {
        label: '提示音文本',
        min: 1,
        max: LIMITS.promptTextMax,
        err,
        fallback: '',
      })
      if (id !== null && title !== '' && text !== '') promptsOut.push({ id, title, text })
    })
  }
  if (promptsOut.length > 0) value.prompts = promptsOut

  // ---- commands ----
  const commandsOut = []
  if (!Array.isArray(input.commands)) {
    err('commands', `commands 必须是数组（${LIMITS.commandsMin}..${LIMITS.commandsMax} 条）`)
  } else {
    if (input.commands.length < LIMITS.commandsMin || input.commands.length > LIMITS.commandsMax) {
      err('commands', `commands 数量必须在 ${LIMITS.commandsMin}..${LIMITS.commandsMax} 之间`)
    }
    const seen = new Set()
    input.commands.forEach((c, i) => {
      const base = `commands[${i}]`
      if (!isPlainObject(c)) {
        err(base, '命令条目必须是对象')
        return
      }
      let id = null
      if (!Number.isInteger(c.id) || c.id < 1 || c.id > LIMITS.commandIdMax) {
        err(`${base}.id`, `id 必须是 1..${LIMITS.commandIdMax} 的整数（0 表示未识别）`)
      } else if (seen.has(c.id)) {
        err(`${base}.id`, `id 重复：命令号 ${c.id} 已在前面的命令中使用`)
      } else {
        seen.add(c.id)
        id = c.id
      }
      const phrase = readText(c.phrase, `${base}.phrase`, {
        label: '触发词',
        min: 1,
        max: LIMITS.phraseMax,
        err,
        fallback: '',
      })
      const replyText = readText(c.replyText, `${base}.replyText`, {
        label: '回复文本',
        min: 0,
        max: LIMITS.replyTextMax,
        required: false,
        err,
        fallback: '',
      })
      let replyTrack = 0
      if (c.replyTrack === undefined || c.replyTrack === null) {
        replyTrack = 0
      } else if (!Number.isInteger(c.replyTrack) || c.replyTrack < 0 || c.replyTrack > LIMITS.replyTrackMax) {
        err(`${base}.replyTrack`, `replyTrack 必须是 0..${LIMITS.replyTrackMax} 的整数（0 表示不播报）`)
      } else {
        replyTrack = c.replyTrack === 0 ? 0 : c.replyTrack
      }
      const action = normalizeAction(c.action, `${base}.action`, err)
      if (id !== null && phrase !== '' && action !== null) {
        commandsOut.push({ id, phrase, replyText, replyTrack, action })
      }
    })
  }
  if (commandsOut.length > 0) value.commands = commandsOut

  const ok = errors.length === 0
  const warnings = ok ? buildWarnings(value) : []
  return { ok, errors, warnings, value }
}
