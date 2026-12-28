/**
 * @file targets/su03t.mjs
 * @brief 目标 su03t：只生成配置包（命令表 JSON、UART 帧表、C 头文件、录音清单、README），不生成也不烧录固件。
 *
 * SU-03T 的真实固件必须由用户在启英泰伦 / Unisound（SmartPi）厂商平台配置唤醒词、词条与串口输出后生成；
 * 本包只携带命令定义与桥接端协议约定。
 */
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

export const VENDOR_NOTE =
  '需在厂商平台导入/生成固件，本工具不直接烧录。SU-03T 固件需在启英泰伦/Unisound（SmartPi）厂商平台用本命令表配置唤醒词、词条与串口输出后生成。'

const UART_ASSUMPTION =
  '待实测：假定识别模块在命令命中时从 UART 输出一行 ASCII `CMD:<id>\\n`。若厂商平台只支持固定十六进制串口码，请按 uart_protocol.md 的十六进制帧表在平台配置输出，或由桥接端固件适配。'

function buildCommandTableJson(config, { id, createdAt, meta }) {
  const commands = config.commands.map((c) => {
    const line = uartLineFor(c.id)
    return {
      id: c.id,
      phrase: c.phrase,
      replyText: c.replyText,
      replyTrack: c.replyTrack,
      replyAudio: c.replyTrack > 0 ? trackAudioPath(c.replyTrack) : null,
      action: c.action.type === 'onenet_desired'
        ? { type: c.action.type, property: c.action.property, value: c.action.value }
        : c.action.type === 'onenet_service'
          ? { type: c.action.type, identifier: c.action.identifier }
          : { type: 'none' },
      uartFrame: {
        line,
        hex: uartHexFor(line),
      },
    }
  })
  const prompts = config.prompts.map((p) => ({
    id: p.id,
    track: p.id,
    audio: trackAudioPath(p.id),
    title: p.title,
    text: p.text,
  }))
  return {
    schemaVersion: 1,
    format: 'park-voice-command-table',
    id,
    target: 'su03t',
    targetName: meta.name,
    flashable: false,
    status: 'config-only',
    vendorNote: VENDOR_NOTE,
    parkName: config.parkName,
    wakeWord: config.wakeWord,
    generatedAt: createdAt,
    uart: {
      assumption: UART_ASSUMPTION,
      baud: config.hardware.voiceUart.baud,
      rxPinOnBridge: config.hardware.voiceUart.rxPin,
      txPinOnBridge: config.hardware.voiceUart.txPin,
      frameTemplate: 'CMD:<id>\n',
      lineEnding: 'LF（桥接端兼容 CRLF 与首尾空格）',
    },
    actionSemantics: {
      none: '仅播报回复，不下发联网动作',
      onenet_service: 'HTTPS POST https://iot-api.heclouds.com/thingmodel/call-service，body {"product_id":"<productId>","device_name":"<deviceName>","identifier":"<identifier>","params":{}}',
      onenet_desired: 'HTTPS POST https://iot-api.heclouds.com/thingmodel/set-device-desired-property，body {"product_id":"<productId>","device_name":"<deviceName>","params":{"<property>":<value>}}',
    },
    bootTrack: config.hardware.bootTrack,
    prompts,
    commands,
  }
}

function buildUartProtocolMd(config, { id, meta }) {
  const baud = config.hardware.voiceUart.baud
  const L = []
  L.push(`# SU-03T UART 帧表（约定 · 待实测）— ${config.parkName}`)
  L.push('')
  L.push(`- 产物 ID：\`${id}\``)
  L.push(`- 目标：${meta.name}（\`su03t\`，config-only）`)
  L.push(`- 厂商提示：${VENDOR_NOTE}`)
  L.push('')
  L.push('## 帧格式（显式假定，待实测）')
  L.push('')
  L.push(`- 串口参数：${baud} 8N1（以桥接端 \`hardware.voiceUart.baud\` 为准）。`)
  L.push('- 帧内容：ASCII 文本行 `CMD:<命令号>\\n`，命令号为十进制（1..255）。')
  L.push('- 桥接端容忍 `\\r\\n`、首尾空格/制表符，以及 `,<置信度>` 后缀（如 `CMD:4,0.93`，只校验格式、不使用）。')
  L.push('- 超过 64 字节的行、非 `CMD:` 开头的行、未知命令号：整行丢弃并打印告警，不崩溃。')
  L.push('- **SU-03T 需在厂商平台把命中命令的串口输出配置为上述文本行；若平台只能输出固定十六进制码，请改用下表“十六进制”列作为平台输出配置，并在桥接固件里按十六进制识别。**')
  L.push('')
  L.push('## 帧表')
  L.push('')
  L.push('| 命令号 | ASCII 帧（含换行） | 十六进制（含 0A） | 触发词 | 回复曲目 | 回复文本 | OneNET 动作 |')
  L.push('|---:|---|---|---|---:|---|---|')
  for (const c of config.commands) {
    const line = uartLineFor(c.id)
    const asciiCell = '`CMD:' + c.id + '\\n`'
    L.push(
      `| ${c.id} | ${asciiCell} | \`${uartHexFor(line)}\` | ${escapeCell(c.phrase)} | ${c.replyTrack === 0 ? '不播报' : c.replyTrack} | ${escapeCell(c.replyText || '（空）')} | ${escapeCell(describeAction(c.action))} |`,
    )
  }
  L.push('')
  L.push('## 动作语义（由桥接端 ESP32-S3 固件执行）')
  L.push('')
  L.push('- `none`：仅播报回复。')
  L.push('- `onenet_service`：`POST https://iot-api.heclouds.com/thingmodel/call-service`，JSON body `{"product_id":"<productId>","device_name":"<deviceName>","identifier":"stop|stand|calibrate","params":{}}`。')
  L.push('- `onenet_desired`：`POST https://iot-api.heclouds.com/thingmodel/set-device-desired-property`，JSON body `{"product_id":"<productId>","device_name":"<deviceName>","params":{"<property>":<value>}}`。')
  L.push('- 属性取值：`speed` ∈ {0, ±0.2, ±0.4, ±0.6, ±0.8, ±1.2, ±1.4, ±1.6, ±1.8}；`led_on`/`magnet_on` ∈ {0,1}；`led_color` ∈ 0..16777215（0xRRGGBB）。')
  L.push('- 认证：`Authorization: <OneNET token>`，产品级 AccessKey；`et = 当前 Unix 秒 + 3600`，`res = products/<productId>`，`sign = base64(HMAC-SHA1(base64decode(productAccessKey), "<et>\\nsha1\\n<res>\\n2018-10-31"))`，URL 编码后拼成 `version=2018-10-31&res=..&et=..&method=sha1&sign=..`。')
  L.push('- 凭据（productId / deviceName / productAccessKey）由桥接端固件配置持有；**本配置包不包含任何密钥**。凭据不全时联网动作跳过并打印“OneNET 未配置”。')
  L.push('')
  L.push('## 单条动作展开')
  L.push('')
  for (const c of config.commands) {
    L.push(`### 命令 ${c.id}：${c.phrase}`)
    L.push('')
    L.push(`- 串口帧：\`CMD:${c.id}\\n\`（hex: \`${uartHexFor(uartLineFor(c.id))}\`）`)
    L.push(`- 回复：曲目 ${c.replyTrack === 0 ? '不播报' : c.replyTrack + '（' + trackAudioPath(c.replyTrack) + '）'}；文本「${c.replyText || '（空）'}」`)
    if (c.action.type === 'none') {
      L.push('- 动作：无（仅回复）')
    } else if (c.action.type === 'onenet_service') {
      L.push(`- 动作：call-service \`identifier="${c.action.identifier}"\`，\`params={}\``)
    } else {
      const isInt = c.action.property !== 'speed'
      L.push(
        `- 动作：set-device-desired-property \`params={"${c.action.property}":${formatNumber(c.action.value)}}\`（${isInt ? '整数' : '浮点'}）`,
      )
    }
    L.push('')
  }
  L.push('## 提示音曲目')
  L.push('')
  L.push('曲目号与播报文本见 `prompts.md`（如桥接端接 DFPlayer Mini，SD 卡文件为 `mp3/NNNN.mp3`）。')
  L.push('')
  return L.join('\n')
}

function buildCommandIdsHeader(config, { id, meta }) {
  const L = []
  L.push('/* 由 0.48/web/voice 生成：SU-03T 配置包命令号定义（桥接端固件可 #include 本文件） */')
  L.push(`/* 产物 id: ${id}；目标: ${meta.name}（config-only，不含固件） */`)
  L.push('#ifndef PARK_COMMAND_IDS_H')
  L.push('#define PARK_COMMAND_IDS_H')
  L.push('')
  L.push(`#define PARK_NAME ${cString(config.parkName)}`)
  L.push(`#define PARK_WAKE_WORD ${cString(config.wakeWord)}`)
  L.push(`#define PARK_CMD_COUNT ${config.commands.length}`)
  L.push(`#define PARK_VOICE_UART_BAUD ${config.hardware.voiceUart.baud}`)
  L.push('')
  L.push('/* 命令号：语音模块命中触发词时输出的整数 id（串口行 "CMD:<id>\\n"） */')
  for (const c of config.commands) {
    L.push(
      `#define PARK_CMD_ID_${c.id} ${c.id}  /* ${cComment(c.phrase)} -> ${cComment(describeAction(c.action))}；回复曲目 ${c.replyTrack} */`,
    )
  }
  L.push('')
  L.push('/* 曲目号：提示音 id / 开机曲目 / 命令回复曲目，对应 mp3/NNNN.mp3 */')
  L.push(`#define PARK_BOOT_TRACK ${config.hardware.bootTrack}`)
  for (const p of config.prompts) {
    L.push(`#define PARK_PROMPT_TRACK_${p.id} ${p.id}  /* ${cComment(p.title)} */`)
  }
  L.push('')
  L.push('#endif /* PARK_COMMAND_IDS_H */')
  L.push('')
  return L.join('\n')
}

function buildSu03tRootReadme({ config, id, createdAt, meta, fileList }) {
  const L = []
  L.push(`# ${config.parkName} · SU-03T 通用配置包`)
  L.push('')
  L.push('| 项目 | 值 |')
  L.push('|---|---|')
  L.push(`| 产物 ID | \`${id}\` |`)
  L.push(`| 目标 | ${meta.name}（\`su03t\`） |`)
  L.push(`| 生成时间（UTC） | ${createdAt} |`)
  L.push('| 可烧录 | **否（config-only）** |')
  L.push(`| 状态 | \`${meta.status}\` — 仅配置包；**${VENDOR_NOTE}** |`)
  L.push('')
  L.push('## 这是什么')
  L.push('')
  L.push('SU-03T 离线语音识别芯片的固件由厂商平台生成，本工具不能直接编译或烧录 SU-03T。本配置包只把网页里配置好的唤醒词、命令词、回复文本/曲目号与动作导出为厂商可参照/导入的中间格式：')
  L.push('')
  L.push('| 文件 | 用途 |')
  L.push('|---|---|')
  const desc = {
    'manifest.json': '产物清单：文件列表、大小、SHA-256、warnings、notes（不含任何密钥）',
    'prompts.md': '录音清单：曲目号 ↔ 播报文本（供播报端准备音频）',
    'README.md': '本文件',
    'su03t/command_table.json': '结构化命令表（唤醒词/触发词/命令号/回复/动作/UART 帧），供脚本转换或在厂商平台逐条录入',
    'su03t/uart_protocol.md': 'UART 帧表与 OneNET 动作语义：帧格式、十六进制展开、每条命令的动作',
    'su03t/park_command_ids.h': 'C 头文件：命令号、曲目号宏定义，可被桥接端固件直接引用',
  }
  for (const f of fileList) {
    if (f === 'manifest.json') continue
    L.push(`| \`${f}\` | ${desc[f] || ''} |`)
  }
  L.push('')
  L.push('## 在厂商平台怎么用')
  L.push('')
  L.push('1. 打开启英泰伦 / Unisound（SmartPi）的 SU-03T 配置工具，新建唤醒词 `' + config.wakeWord + '`。')
  L.push('2. 按 `su03t/command_table.json` 的 `commands[]` 逐条添加命令词（`phrase`），把命中后的串口输出配置为对应的 `CMD:<id>\\n` 文本行（或按 `uart_protocol.md` 的十六进制列配置）。真实平台是否支持文本行输出**待实测**。')
  L.push('3. 回复语音（TTS 或录音）与提示音按 `commands[].replyText`、`prompts[]`、`prompts.md` 在平台内配置；曲目号只对 DFPlayer 类播报端有意义。')
  L.push('4. 在平台生成并烧录 SU-03T 固件（由用户自行操作，本工具不参与、不烧录）。')
  L.push('5. ESP32-S3 桥接端（如使用 `esp32s3-park` 产物）按 `uart_protocol.md` 解析 `CMD:<id>` 并执行 OneNET 动作。')
  L.push('')
  L.push('## 已验证 / 未验证')
  L.push('')
  L.push('- [x] 配置通过 schema 校验；`command_table.json` 可被 `JSON.parse` 解析；`manifest.json` 的 size/sha256 覆盖全部生成文件（manifest 自身除外）。')
  L.push('- [ ] **未在 SU-03T 厂商平台导入验证**：平台字段名、串口输出配置方式、`CMD:<id>` 文本行是否可行均待实测。')
  L.push('- [ ] 未生成、未编译、未烧录 SU-03T 固件（本工具不直接烧录）。')
  L.push('- [ ] 未在真实硬件上验证唤醒/识别/串口输出。')
  L.push('')
  L.push('## 安全提醒')
  L.push('')
  L.push('- 本配置包不包含 WiFi 密码、OneNET AccessKey；`manifest.json` 也不包含。')
  L.push('- OneNET 动作由桥接端固件执行；需在桥接端配置 productId / deviceName / productAccessKey。')
  L.push('')
  return L.join('\n')
}

export async function render({ config, id, now, meta }) {
  const createdAt = now.toISOString()
  const files = {}
  const table = buildCommandTableJson(config, { id, createdAt, meta })
  files['su03t/command_table.json'] = JSON.stringify(table, null, 2) + '\n'
  files['su03t/uart_protocol.md'] = buildUartProtocolMd(config, { id, meta })
  files['su03t/park_command_ids.h'] = buildCommandIdsHeader(config, { id, meta })
  files['prompts.md'] = buildPromptsMarkdown(config, {
    id,
    targetName: meta.name,
    targetId: meta.id,
    createdAt,
    audioNote: 'SU-03T 平台若使用自有 TTS/音条，可忽略曲目号，按播报文本在平台内配置；若桥接端接 DFPlayer Mini，则沿用 mp3/NNNN.mp3。',
  })
  const fileList = [...Object.keys(files), 'README.md'].sort()
  files['README.md'] = buildSu03tRootReadme({ config, id, createdAt, meta, fileList })
  const notes = [
    'config-only：不生成可烧录固件；' + VENDOR_NOTE,
    'SU-03T 厂商平台导入与串口输出格式未验证（待实测）；命令表为中间格式，字段需按厂商工具实际要求调整。',
    'UART 帧格式为显式假定：ASCII 行 `CMD:<id>\\n`，并在 uart_protocol.md 给出十六进制回退表示。',
    'OneNET 仅实现产品级 AccessKey；本包不含任何密钥。',
  ]
  return { files, notes }
}
