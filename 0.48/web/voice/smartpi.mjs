/**
 * SmartPi（智能公元）语音模块配置编排：把平衡机器狗语音配置转成「平台填写清单 + UART 帧协议 + 主控侧接收头文件」。
 * 语音固件由智能公元平台生成/下载，本模块不编译语音模型、不生成官方固件、不自动烧录。
 * 帧格式（自定义输出，需在平台每条命令的 UART 输出里填对应 hex）：AA 55 <id> <cs> 55 AA
 *   cs = (0xAA ^ 0x55 ^ id ^ 0x55 ^ 0xAA) ^ 0x5A ，即所有前 5 字节异或后再异或 0x5A（非零校验）。
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

export const SMART_PI_URL = 'https://smartpi.cn/#/'
export const SMARTPI_BUNDLE_VERSION = 1
export const SMARTPI_ID_RE = /^smartpi-\d{8}-\d{6}-[A-Za-z0-9]{4}$/
export const FRAME_HEAD = [0xaa, 0x55, 0x00, 0x00, 0x55, 0xaa]

function hex2(n) { return n.toString(16).toUpperCase().padStart(2, '0') }

export function frameFor(id) {
  if (!Number.isInteger(id) || id < 1 || id > 254) throw new Error('命令 id 必须是 1..254 的整数')
  const cs = (0xaa ^ 0x55 ^ id ^ 0x55 ^ 0xaa ^ 0x5a) & 0xff
  const bytes = [0xaa, 0x55, id, cs, 0x55, 0xaa]
  return { bytes, hex: bytes.map(hex2).join(' '), compact: bytes.map(hex2).join('') }
}

function sanitizeText(v, max, field) {
  if (typeof v !== 'string') throw new Error(`${field} 必须是字符串`)
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!s) throw new Error(`${field} 不能为空`)
  if (s.length > max) throw new Error(`${field} 超过 ${max} 字`)
  return s
}

/** @brief 由网页配置构建 SmartPi 填写清单（纯函数，不写盘、不保留任何 OneNET/WiFi 凭据） */
export function buildSmartPiPlan(input, { now = new Date() } = {}) {
  if (!input || typeof input !== 'object') throw new Error('缺少 config')
  // parkName / park_voice_* 为兼容旧接口保留的标识符；对用户显示为产品名称/机器狗动作。
  const parkName = sanitizeText(input.parkName ?? '平衡机器狗', 40, 'parkName')
  const wakeWord = sanitizeText(input.wakeWord ?? '你好小星', 30, 'wakeWord')
  const model = sanitizeText(input.model || 'CI-03T', 24, 'model')
  const baud = Number(input.baud ?? input.hardware?.voiceUart?.baud ?? 9600)
  if (!Number.isInteger(baud) || baud < 1200 || baud > 921600) throw new Error('波特率须为 1200..921600 的整数')
  if (!Array.isArray(input.commands) || input.commands.length === 0) throw new Error('至少需要一条语音命令')
  if (input.commands.length > 50) throw new Error('命令词暂限 50 条（平台上限以实物模组为准）')
  const seen = new Set()
  const seenPhrase = new Set()
  const commands = input.commands.map((c, i) => {
    const id = Number(c.id)
    if (!Number.isInteger(id) || id < 1 || id > 254) throw new Error(`commands[${i}].id 必须是 1..254`)
    if (seen.has(id)) throw new Error(`命令 id 重复：${id}`)
    seen.add(id)
    const phrase = sanitizeText(c.phrase, 40, `commands[${i}].phrase`)
    if (seenPhrase.has(phrase)) throw new Error(`命令词重复：${phrase}`)
    seenPhrase.add(phrase)
    const reply = typeof c.replyText === 'string' ? c.replyText.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) : ''
    const frame = frameFor(id)
    return { id, phrase, reply, action: c.action && typeof c.action === 'object' ? { type: String(c.action.type || 'none'), identifier: c.action.identifier ? String(c.action.identifier) : '' } : { type: 'none', identifier: '' }, frameHex: frame.hex, frameBytes: frame.bytes }
  })
  return {
    version: SMARTPI_BUNDLE_VERSION,
    platform: SMART_PI_URL,
    generatedAt: now.toISOString(),
    parkName,
    model,
    wakeWord,
    uart: { baud, dataBits: 8, stopBits: 1, parity: 'none', frame: 'AA 55 <id> <cs> 55 AA', frameLen: 6, note: '主控侧接收建议 3.3V TTL；语音模组引脚以平台 pinmux 与规格书为准' },
    mcuSideAssumption: { rxPin: input.hardware?.voiceUart?.rxPin ?? null, txPin: input.hardware?.voiceUart?.txPin ?? null, note: 'ESP32 侧引脚假设，不代表语音模组引脚' },
    commands,
    limits: [
      '语音模型/命令词容量与是否支持自定义 UART 十六进制输出，以智能公元平台对所选模组显示为准',
      '平台生成/发布固件可能需登录账号并耗时数分钟；本页不代登录、不代发布',
      '烧录工具、固件文件格式与烧录串口由官方固件包说明决定，本页不假定 esptool 可用',
    ],
  }
}

function csvCell(s) { return '"' + String(s).replace(/"/g, '""') + '"' }
function cIdent(action, id) {
  const raw = `${action?.type || 'none'}_${action?.identifier || ''}`.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase()
  return `PARK_VOICE_ACTION_${id}_${raw || 'NONE'}`
}

/** @brief 生成主控侧接收头文件（仅解析本页定义的 6 字节帧，不含网络/凭据） */
export function renderHostHeader(plan) {
  const L = []
  L.push('/* 自动生成：与 SMARTPI_SETUP.md / commands.csv 配套；语音固件由智能公元平台生成，本头文件只做主控侧 UART 收帧解析。 */')
  L.push('#ifndef PARK_VOICE_UART_H')
  L.push('#define PARK_VOICE_UART_H')
  L.push('#include <stdint.h>')
  L.push('')
  L.push(`#define PARK_VOICE_UART_BAUD ${plan.uart.baud}u`)
  L.push('#define PARK_VOICE_FRAME_LEN 6')
  L.push('#define PARK_VOICE_SYNC0 0xAAu')
  L.push('#define PARK_VOICE_SYNC1 0x55u')
  L.push('#define PARK_VOICE_TAIL0 0x55u')
  L.push('#define PARK_VOICE_TAIL1 0xAAu')
  L.push('')
  L.push('typedef enum {')
  for (const c of plan.commands) L.push(`  ${cIdent(c.action, c.id)} = ${c.id},  /* ${c.phrase.replace(/\*\//g, '* /')} */`)
  L.push('} park_voice_cmd_t;')
  L.push('')
  L.push('/* cs：前 5 字节异或后再异或 0x5A */')
  L.push('static inline uint8_t park_voice_checksum(uint8_t id)')
  L.push('{')
  L.push('  return (uint8_t)((PARK_VOICE_SYNC0 ^ PARK_VOICE_SYNC1 ^ id ^ PARK_VOICE_TAIL0 ^ PARK_VOICE_TAIL1) ^ 0x5Au);')
  L.push('}')
  L.push('')
  L.push('/* 返回值：>=1 命令 id；0 非本协议/校验失败。参数可为 NULL。 */')
  L.push('static inline int park_voice_parse(const uint8_t *buf, unsigned len)')
  L.push('{')
  L.push('  if (!buf || len != PARK_VOICE_FRAME_LEN) return 0;')
  L.push('  if (buf[0] != PARK_VOICE_SYNC0 || buf[1] != PARK_VOICE_SYNC1 || buf[4] != PARK_VOICE_TAIL0 || buf[5] != PARK_VOICE_TAIL1) return 0;')
  L.push('  if (buf[2] == 0u) return 0;')
  L.push('  if (buf[3] != park_voice_checksum(buf[2])) return 0;')
  L.push('  return (int)buf[2];')
  L.push('}')
  L.push('')
  L.push('#endif /* PARK_VOICE_UART_H */')
  return L.join('\n') + '\n'
}

export function renderStepGuide(plan) {
  const rows = plan.commands.map((c) => `| ${c.id} | ${c.phrase} | ${c.reply || '（留空）'} | \`${c.frameHex}\` | ${c.action.type}${c.action.identifier ? ':' + c.action.identifier : ''} |`).join('\n')
  return [
    `# ${plan.parkName} · 智能公元（SmartPi）语音模块配置步骤`,
    '',
    `> 生成时间 ${plan.generatedAt}；本文件只给填写清单与协议，不包含账号、OneNET AccessKey、WiFi 密码。`,
    `> 平台入口：${SMART_PI_URL}`,
    '',
    `- 产品名：${plan.parkName}`,
    `- 目标模组（待与实物核对）：${plan.model}`,
    `- 唤醒词：${plan.wakeWord}`,
    `- 串口参数（主控接收侧）：${plan.uart.baud} bps，8N1，帧格式 \`${plan.uart.frame}\`，共 ${plan.uart.frameLen} 字节`,
    '',
    '## 一、在智能公元平台生成并下载固件',
    '',
    '1. 打开 ' + SMART_PI_URL + ' ，登录后进入「产品管理 → 所有产品 → 创建产品」。',
    `2. 产品名称填 \`${plan.parkName}\`；方案选「纯离线方案」（若实际要离在线混合，请按所选模组的官方指南操作）；模组型号按实物选择，本清单按 \`${plan.model}\` 预填，需在平台确认该模组存在。`,
    `3. 唤醒词自定义：填 \`${plan.wakeWord}\`；命令词表按下方表格逐条添加。`,
    '4. 命令词自定义：每条命令的触发词、回复语照表填写；在「控制详情 / 添加控制」里添加「串口输出」控制。',
    `5. 串口输出参数：把该行的帧十六进制填进去（空格格式若平台不接受则去掉空格或按平台示例改写，但字节顺序必须一致）；UART 引脚在 Pin 脚配置里启用并核对规格书的 TX/RX 与电平（TTL 3.3V），所在 UART 与波特率按模组能力设置（期望 ${plan.uart.baud}）。`,
    '6. 点击「配置检查」排除冲突后「发布版本」；云端生成耗时以平台提示为准。',
    '7. 生成完成后「下载固件」到本机（通常为压缩包，含固件 bin 与官方烧录说明）。',
    '',
    '## 二、命令词 → 串口帧对照表',
    '',
    '| id | 命令词 | 回复语 | 串口输出 HEX | 机器狗动作（预留） |',
    '|---|---|---|---|---|',
    rows,
    '',
    '## 三、下载物回填与烧录（需用户/串口负责人 r5 确认）',
    '',
    '1. 把官方下载的固件包放到本机后，可在网页「语音模块 → SmartPi 流程」登记固件文件（只记录文件名/大小/SHA-256，用于审计，不上传云端）。',
    '2. 烧录必须使用固件包内指定工具与接线说明（部分模组需专用烧录器或在 Windows 下用厂商工具）；本网页不自动执行未知烧录工具、不假定 esptool。',
    '3. 串口独占：烧录前确认手机 App 未占用同一串口/蓝牙，且 r7 K230 等同事未在用该 USB 口；烧录由 r5/用户操作。',
    '4. 烧录后上电，逐条说出命令词，用串口监视确认真实输出是否等于上表 HEX；再用主控解析 `park_voice_uart.h` 的 `park_voice_parse` 验证。',
    '',
    '## 四、主控侧接线假设（待实测）',
    '',
    `- 本网页保存的 ESP32 侧接收 UART 假设：RX=${plan.mcuSideAssumption.rxPin ?? '未填'}，TX=${plan.mcuSideAssumption.txPin ?? '未填'}，波特率 ${plan.uart.baud}。`,
    '- 语音模组的 TX 接主控 RX、GND 共地；电平 3.3V TTL。语音模组自身 TX/RX 引脚以平台 pinmux 与规格书为准，两者不是同一组编号。',
    '',
    ...(plan.model.toUpperCase() === 'CI-03T' ? [
      '## 五、CI-03T 专用参考（公开资料整理，烧录前以官方随包文档与丝印核对）',
      '',
      '- 平台入口：智能公元「离线语音 → CI-03T 系列」，与 SU-03T 入口/配置界面/固件/烧录软件不通用；创建产品时请选到 CI-03T 或对应 CI1302 系列再填表。',
      '- 下载物：公开资料显示 CI-03T 平台下载通常为 SDK/固件压缩包（可能含烧录软件与说明），具体文件名/格式以本次平台下载为准；请把实际下载到的关键文件（通常为 .bin 或压缩包）在网页「固件登记」填入本机路径，记录大小与 SHA-256。',
      '- 烧录工具：公开资料指向开发包/烧录资料中的 `PACK_UPDATE_TOOL.exe`（Windows）；固件选不带 update 后缀的 bin，路径不要含中文。以实际下载包内说明为准。',
      '- 烧录接线（第三方资料，待实测）：USB-TTL 5V→VCC、GND→GND、TXD→B6(RX0)、RXD→B5(TX0)；供电按官方要求使用 5V，部分版本 B5/B6 需上拉。官方烧录文档与接线图：https://help.aimachip.com/docs/offline_ci03t （模块烧录资料：CH340 驱动、模块烧录软件、模块烧录文档）。',
      '- B5/B6 同时是串口/烧录脚：烧录阶段不要让 ESP32 或 USB-TTL 同时驱动同一根线；先断开主控 TX/RX，只保留烧录连接，烧完再恢复主控接线。烧录完成后如果主控没有收到帧，先用串口助手单独看 B5(TX0) 输出并核对平台所选波特率与引脚。',
      '- 回复语播报/TTS 能力取决于 CI-03T 具体版本（公开资料称 TTS 需专用版本），以平台能力与实物为准；串口输出只依赖命令词触发与 UART 配置。',
      '',
    ] : []),
    '## 六、已知边界',
    '',
    ...plan.limits.map((x) => `- ${x}`),
    '- 本工具替代原先自研的「ESP32 语音终端固件生成器」定位：语音识别/合成由智能公元平台固件承担；源自研生成器保留仅为历史占位，不再作为交付方案。',
    '',
  ].join('\n')
}

export function renderCsv(plan) {
  const head = ['id', 'phrase', 'reply', 'frame_hex', 'uart_baud', 'action_type', 'action_identifier'].join(',')
  return [head, ...plan.commands.map((c) => [c.id, c.phrase, c.reply, c.frameHex, plan.uart.baud, c.action.type, c.action.identifier].map(csvCell).join(','))].join('\r\n') + '\r\n'
}

function sha256(buf) { return createHash('sha256').update(buf).digest('hex') }

/** @brief 导出 SmartPi 配置包（非官方固件，仅清单/协议/步骤/主控头文件）到 outDir 新目录，不覆盖已有目录 */
export function exportSmartPiBundle(input, { outDir, now = new Date() } = {}) {
  if (!outDir) throw new Error('缺少 outDir')
  const plan = buildSmartPiPlan(input, { now })
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14)
  let id, dir
  for (let i = 0; i < 5; i++) {
    id = `smartpi-${stamp.slice(0, 8)}-${stamp.slice(8, 14)}-${randomBytes(2).toString('hex').toUpperCase().replace(/[^A-Za-z0-9]/g, '0').slice(0, 4)}`
    dir = path.join(path.resolve(outDir), id)
    if (!existsSync(dir)) break
    id = null
  }
  if (!id) throw new Error('无法分配唯一产物目录')
  mkdirSync(dir, { recursive: false })
  const files = {
    'SMARTPI_SETUP.md': renderStepGuide(plan),
    'commands.csv': renderCsv(plan),
    'smartpi_plan.json': JSON.stringify(plan, null, 2) + '\n',
    'park_voice_uart.h': renderHostHeader(plan),
    'FLASH_WIRING_TODO.md': [
      `# ${plan.parkName} · 语音模块烧录与接线记录（待实测）`, '',
      `- 平台：${SMART_PI_URL}；模组：${plan.model}；串口期望 ${plan.uart.baud} 8N1`, '',
      '1. 官方固件包（用户在智能公元平台生成并下载）路径/文件名：待填写', '2. SHA-256：待登记', '3. 烧录工具与版本：以固件包说明为准，待填写', '4. 烧录串口与证据日志：待 r5 实测', '5. 上电后逐条命令串口回显 HEX 与 `park_voice_uart.h` 解析结果：待实测', '',
    ].join('\n'),
  }
  const list = []
  for (const [name, content] of Object.entries(files)) {
    const buf = Buffer.from(content, 'utf8')
    writeFileSync(path.join(dir, name), buf)
    list.push({ path: name, size: buf.length, sha256: sha256(buf) })
  }
  const manifest = { schemaVersion: SMARTPI_BUNDLE_VERSION, kind: 'smartpi-plan-bundle', id, createdAt: now.toISOString(), parkName: plan.parkName, model: plan.model, files: list, note: '仅平台配置清单与主控解析头文件；不含语音固件/模型，未烧录' }
  const mbuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  writeFileSync(path.join(dir, 'manifest.json'), mbuf)
  return { id, dir, manifest, plan }
}

/** @brief 列出已导出的 SmartPi 配置包（只认目录内 manifest kind） */
export function listSmartPiBundles(outDir) {
  if (!outDir || !existsSync(outDir)) return []
  const out = []
  for (const name of readdirSync(outDir).filter((n) => SMARTPI_ID_RE.test(n)).sort().reverse()) {
    try {
      const m = JSON.parse(readFileSyncSafe(path.join(outDir, name, 'manifest.json')))
      if (m && m.kind === 'smartpi-plan-bundle') out.push({ id: name, parkName: m.parkName, model: m.model, createdAt: m.createdAt, files: Array.isArray(m.files) ? m.files.length : 0, note: m.note })
    } catch { /* 损坏目录忽略 */ }
  }
  return out
}
function readFileSyncSafe(p) { return readFileSync(p, 'utf8') }
