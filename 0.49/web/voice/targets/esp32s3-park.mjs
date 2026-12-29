/**
 * @file targets/esp32s3-park.mjs
 * @brief 目标 esp32s3-park：生成完整 PlatformIO（Arduino）工程 + 录音清单 + 根 README。
 *
 * 模板文件位于 ../templates/esp32s3-park/，逐字节复制；park_config.h、prompts.md、README.md 由配置渲染。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildPromptsMarkdown,
  cComment,
  cString,
  describeAction,
  escapeCell,
  formatNumber,
  trackAudioPath,
  uartHexFor,
  uartLineFor,
} from '../render.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TPL_DIR = path.resolve(HERE, '..', 'templates', 'esp32s3-park')

/** [模板相对路径, 产物内相对路径] */
const TEMPLATE_ENTRIES = [
  ['platformio.ini', 'firmware/platformio.ini'],
  ['README.md', 'firmware/README.md'],
  ['src/main.cpp', 'firmware/src/main.cpp'],
  ['src/dfplayer.h', 'firmware/src/dfplayer.h'],
  ['src/dfplayer.cpp', 'firmware/src/dfplayer.cpp'],
  ['src/onenet_http.h', 'firmware/src/onenet_http.h'],
  ['src/onenet_http.cpp', 'firmware/src/onenet_http.cpp'],
]

function cFloat(v) {
  return `${Number.isInteger(v) ? v.toFixed(1) : String(Number(v.toFixed(6)))}f`
}

/**
 * 生成 firmware/src/park_config.h。
 * 内容含 WiFi 密码与 OneNET AccessKey 明文 —— 产物私有，禁止提交/外传。
 */
export function buildParkConfigHeader(config, id) {
  const onenetConfigured =
    config.productId !== '' && config.deviceName !== '' && config.productAccessKey !== '' ? 1 : 0
  const wifiConfigured = config.wifi.ssid !== '' ? 1 : 0
  const L = []
  L.push('// 本文件由 0.49/web/voice 自动生成（target=esp32s3-park），请勿手工修改。')
  L.push(`// 产物 id: ${id}（不含 id 以外的用户输入；以下常量来自页面配置）`)
  L.push('// 安全提示：本文件含 WiFi 密码与 OneNET AccessKey 明文，请勿提交到仓库或对外分享。')
  L.push('#ifndef PARK_CONFIG_H')
  L.push('#define PARK_CONFIG_H')
  L.push('')
  L.push('#include <stdint.h>')
  L.push('')
  L.push(`#define PARK_ID ${cString(id)}`)
  L.push(`#define PARK_NAME ${cString(config.parkName)}`)
  L.push(`#define PARK_WAKE_WORD ${cString(config.wakeWord)}`)
  L.push('')
  L.push('// WiFi STA；SSID 为空时 PARK_WIFI_CONFIGURED=0，固件跳过联网。')
  L.push(`#define PARK_WIFI_SSID ${cString(config.wifi.ssid)}`)
  L.push(`#define PARK_WIFI_PASSWORD ${cString(config.wifi.password)}`)
  L.push(`#define PARK_WIFI_CONFIGURED ${wifiConfigured}`)
  L.push('')
  L.push('// OneNET 产品级凭据（deviceName 是设备名，同时用于产品级 token 的请求体）。')
  L.push(`#define PARK_ONENET_PRODUCT_ID ${cString(config.productId)}`)
  L.push(`#define PARK_ONENET_DEVICE_NAME ${cString(config.deviceName)}`)
  L.push(`#define PARK_ONENET_ACCESS_KEY ${cString(config.productAccessKey)}`)
  L.push(`#define PARK_ONENET_CONFIGURED ${onenetConfigured}`)
  L.push('')
  L.push('// 硬件引脚（真实底板未知，以下为页面配置的假定值；空连接时用杜邦线核对）。')
  L.push('// Serial1 = 语音识别模块 UART；Serial2 仅 TX = DFPlayer Mini。')
  L.push(`#define PARK_VOICE_UART_RX ${config.hardware.voiceUart.rxPin}`)
  L.push(`#define PARK_VOICE_UART_TX ${config.hardware.voiceUart.txPin}`)
  L.push(`#define PARK_VOICE_UART_BAUD ${config.hardware.voiceUart.baud}`)
  L.push(`#define PARK_MP3_TX_PIN ${config.hardware.mp3.txPin}`)
  L.push(`#define PARK_MP3_VOLUME ${config.hardware.mp3.volume}`)
  L.push(`#define PARK_BOOT_TRACK ${config.hardware.bootTrack}`)
  L.push('')
  L.push('// 命令动作类型')
  L.push('#define PARK_ACTION_NONE 0')
  L.push('#define PARK_ACTION_SERVICE 1')
  L.push('#define PARK_ACTION_DESIRED 2')
  L.push('')
  L.push('// 提示音：id 即曲目号，对应 SD 卡 mp3/NNNN.mp3。')
  L.push('struct ParkPromptDef {')
  L.push('  uint16_t id;')
  L.push('  const char *title;')
  L.push('  const char *text;')
  L.push('};')
  L.push('')
  L.push('static const ParkPromptDef PARK_PROMPTS[] = {')
  for (const p of config.prompts) {
    L.push(`    {${p.id}, ${cString(p.title)}, ${cString(p.text)}},`)
  }
  L.push('};')
  L.push('static const uint16_t PARK_PROMPT_COUNT = (uint16_t)(sizeof(PARK_PROMPTS) / sizeof(PARK_PROMPTS[0]));')
  L.push('')
  L.push('// 命令表：语音识别模块输出 CMD:<id> 后按 id 查表。')
  L.push('// action: PARK_ACTION_NONE=仅回复；PARK_ACTION_SERVICE=target 为 OneNET 服务标识；')
  L.push('//         PARK_ACTION_DESIRED=target 为属性名，isInt=1 时 value 按整数下发（led_on/led_color/magnet_on），否则按浮点（speed）。')
  L.push('// replyTrack: 0 表示不播报；1..2999 播放 mp3/<四位补零>.mp3。')
  L.push('struct ParkCommandDef {')
  L.push('  uint8_t id;')
  L.push('  const char *phrase;')
  L.push('  const char *reply;')
  L.push('  uint16_t replyTrack;')
  L.push('  uint8_t action;')
  L.push('  const char *target;')
  L.push('  uint8_t isInt;')
  L.push('  float value;')
  L.push('};')
  L.push('')
  L.push('static const ParkCommandDef PARK_COMMANDS[] = {')
  for (const c of config.commands) {
    let actionCode = 'PARK_ACTION_NONE'
    let target = '""'
    let isInt = 0
    let value = 0
    if (c.action.type === 'onenet_service') {
      actionCode = 'PARK_ACTION_SERVICE'
      target = cString(c.action.identifier)
      isInt = 1
      value = 0
    } else if (c.action.type === 'onenet_desired') {
      actionCode = 'PARK_ACTION_DESIRED'
      target = cString(c.action.property)
      if (c.action.property === 'speed') {
        isInt = 0
        value = c.action.value
      } else {
        isInt = 1
        value = c.action.value
      }
    }
    L.push(
      `    // ${c.id}: ${cComment(c.phrase)} -> ${cComment(describeAction(c.action))}`,
    )
    L.push(
      `    {${c.id}, ${cString(c.phrase)}, ${cString(c.replyText)}, ${c.replyTrack}, ${actionCode}, ${target}, ${isInt}, ${cFloat(value)}},`,
    )
  }
  L.push('};')
  L.push('static const uint16_t PARK_COMMAND_COUNT = (uint16_t)(sizeof(PARK_COMMANDS) / sizeof(PARK_COMMANDS[0]));')
  L.push('')
  L.push('#endif  // PARK_CONFIG_H')
  L.push('')
  return L.join('\n')
}

/** 产物根 README.md（esp32s3-park）。 */
export function buildEsp32RootReadme({ config, id, createdAt, meta, fileList }) {
  const compileVerified = meta.status === 'compile-verified'
  const wifiOn = config.wifi.ssid !== ''
  const onenetOn = config.productId !== '' && config.deviceName !== '' && config.productAccessKey !== ''
  const L = []
  L.push(`# ${config.parkName} · 语音模块产物`)
  L.push('')
  L.push('| 项目 | 值 |')
  L.push('|---|---|')
  L.push(`| 产物 ID | \`${id}\` |`)
  L.push(`| 目标 | ${meta.name}（\`${meta.id}\`） |`)
  L.push(`| 生成时间（UTC） | ${createdAt} |`)
  L.push(`| 可烧录 | ${meta.flashable ? '是（需用户/烧录适配层另行确认）' : '否'} |`)
  L.push(`| 验证状态 | \`${meta.status}\` — ${compileVerified ? '模板工程已用 PlatformIO 实际编译通过，未在真实硬件上运行' : '仅配置与结构校验，尚未编译'} |`)
  L.push('')
  L.push('## 产物结构')
  L.push('')
  L.push('| 文件 | 说明 |')
  L.push('|---|---|')
  const desc = {
    'manifest.json': '产物清单：文件列表、大小、SHA-256、warnings、notes（不含任何密钥）',
    'prompts.md': '录音清单：曲目号 ↔ SD 卡 mp3/NNNN.mp3 ↔ 播报文本',
    'README.md': '本文件',
    'firmware/platformio.ini': 'PlatformIO 工程配置（espressif32@6.5.0 / Arduino / esp32s3-devkitc-1）',
    'firmware/README.md': '固件说明：接线假定、串口协议、DFPlayer 帧、OneNET 动作、已知限制、待实测清单',
    'firmware/src/park_config.h': '由配置生成的常量与命令表（含 WiFi 密码与 AccessKey 明文，勿外传）',
    'firmware/src/main.cpp': '串口行解析、命令分发、WiFi 保活、启动日志',
    'firmware/src/dfplayer.h': 'DFPlayer Mini 驱动接口',
    'firmware/src/dfplayer.cpp': 'DFPlayer Mini 驱动实现（0x06 音量、0x0F 播曲目）',
    'firmware/src/onenet_http.h': 'OneNET HTTPS 调用接口',
    'firmware/src/onenet_http.cpp': 'OneNET Token 计算与 HTTPS POST 实现',
  }
  for (const f of fileList) {
    if (f === 'manifest.json') continue
    L.push(`| \`${f}\` | ${desc[f] || ''} |`)
  }
  L.push('')
  L.push('## 配置摘要')
  L.push('')
  L.push(`- 公园名称：${config.parkName}`)
  L.push(`- 唤醒词：${config.wakeWord}（由语音识别模块负责；ESP32 固件只解析 \`CMD:<id>\` 行）`)
  L.push(`- WiFi：${wifiOn ? '已填 SSID（密码不在此处展示）' : '未配置 SSID → 固件照常编译运行，但不联网'}`)
  L.push(`- OneNET：${onenetOn ? '凭据已填（AccessKey 不在此处展示）' : '凭据不完整 → 固件照常编译运行，联网动作跳过并打印“OneNET 未配置”'}`)
  L.push(
    `- 引脚：语音 UART rx=GPIO${config.hardware.voiceUart.rxPin} tx=GPIO${config.hardware.voiceUart.txPin} @ ${config.hardware.voiceUart.baud}；DFPlayer TX=GPIO${config.hardware.mp3.txPin}；音量 ${config.hardware.mp3.volume}；开机曲目 ${config.hardware.bootTrack}`,
  )
  L.push('')
  L.push('| 命令号 | 触发词 | 回复曲目 | 动作 |')
  L.push('|---:|---|---:|---|')
  for (const c of config.commands) {
    L.push(`| ${c.id} | ${escapeCell(c.phrase)} | ${c.replyTrack === 0 ? '不播报' : c.replyTrack} | ${escapeCell(describeAction(c.action))} |`)
  }
  L.push('')
  L.push('## 使用步骤')
  L.push('')
  L.push('1. 按 `prompts.md` 录制/准备音频，按 `mp3/NNNN.mp3` 放入 SD 卡根目录 `mp3/` 下，插入 DFPlayer Mini 模块。')
  L.push('2. 核对接线（见 `firmware/README.md` 的引脚假定表）：语音模块 UART 接 `voiceUart` 引脚，DFPlayer RX 接 `mp3.txPin`，共地。')
  L.push('3. 仅编译：`pio run -d firmware`（本机需 PlatformIO 与 `espressif32@6.5.0`；无第三方库依赖）。')
  L.push('4. 烧录：由用户或烧录适配层确认端口并显式发起后执行 `pio run -d firmware --target upload`。**生成器本身不烧录、不占用任何串口。**')
  L.push('5. 串口监视 115200：应看到 `PARK READY park=' + config.parkName + ' commands=' + config.commands.length + '`。')
  L.push('6. 修改配置请回到网页重新生成（新产物 id）；不要手改本目录内文件后再期待清单一致。')
  L.push('')
  L.push('## 已验证 / 未验证')
  L.push('')
  L.push('- [x] 配置通过 schema 校验；`manifest.json` 的 size/sha256 覆盖全部生成文件（manifest 自身除外）。')
  if (compileVerified) {
    L.push('- [x] 生成的 `firmware/` 工程已用 PlatformIO 实际编译通过（只编译，未烧录）。')
  } else {
    L.push('- [ ] 生成的 `firmware/` 工程尚未编译验证。')
  }
  L.push('- [ ] 未在真实语音硬件上运行：唤醒词命中、识别模块是否输出 `CMD:<id>` UART 行协议、电平/波特率、DFPlayer 接线与曲目、WiFi、NTP、OneNET 联动、小车运动均**待实测**。')
  L.push('- [ ] TLS 证书未校验（`setInsecure()`）；OneNET Token 只实现产品级 AccessKey。')
  L.push('')
  L.push('## 安全提醒')
  L.push('')
  L.push('- `firmware/src/park_config.h` 含 WiFi 密码与 OneNET AccessKey **明文**（会被编译进固件，可从设备读出）。请把整个产物目录视为私密数据，不要提交、外发或公开分享。')
  L.push('- 该文件位于 `0.49/web/generated/`；该目录应保持在 `.gitignore` 中（本仓库 `0.49/web/.gitignore` 已含 `generated/`）。本模块自身不写 `.gitignore`。')
  L.push('- `manifest.json`、本 README 与 `prompts.md` 不包含 AccessKey、WiFi 密码。')
  L.push('- 首次联动小车建议架空车轮，并先验证“停一下”急停链路。')
  L.push('')
  return L.join('\n')
}

export async function render({ config, id, now, meta }) {
  const files = {}
  for (const [srcRel, outRel] of TEMPLATE_ENTRIES) {
    files[outRel] = await readFile(path.join(TPL_DIR, ...srcRel.split('/')), 'utf8')
  }
  files['firmware/src/park_config.h'] = buildParkConfigHeader(config, id)
  files['prompts.md'] = buildPromptsMarkdown(config, {
    id,
    targetName: meta.name,
    targetId: meta.id,
    createdAt: now.toISOString(),
    audioNote: 'DFPlayer Mini 读取 SD 卡根目录 `mp3/` 文件夹；若模块不识别，请确认 SD 卡为 FAT32、文件名全小写 `mp3/0001.mp3`。',
  })
  const fileList = [...Object.keys(files), 'README.md'].sort()
  files['README.md'] = buildEsp32RootReadme({ config, id, createdAt: now.toISOString(), meta, fileList })
  const notes = [
    '真实语音底板型号未知：引脚按 esp32s3-devkitc-1 通用 DevKit 假定，接线与电平待实测。',
    '语音输入协议为显式假定：识别模块需输出 ASCII 行 `CMD:<id>\\n`（容忍 \\r\\n、首尾空白、可选 ,<score>），待实测。',
    'OneNET 仅实现产品级 AccessKey 的 Token；TLS 使用 setInsecure() 不校验证书链。',
    '已用 PlatformIO 真实编译生成工程（仅编译，未烧录）：' + (meta.status === 'compile-verified' ? '是' : '否'),
  ]
  if (meta.status !== 'compile-verified') {
    notes.push('本次未完成真实编译验证：本机缺少 Arduino 2.0.14 所需的 toolchain-xtensa-esp32s3 8.4.0+2021r2-patch5，PlatformIO 补装下载过慢已中止；能否编译通过待有工具链后执行 pio run -d firmware 确认。')
  }
  return { files, notes }
}

// 供其他模块/测试复用的帧工具（避免重复实现）
export { uartHexFor, uartLineFor, trackAudioPath, formatNumber }
