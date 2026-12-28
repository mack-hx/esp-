/**
 * @file render.mjs
 * @brief 生成产物用的文本渲染辅助：C 字面量转义、表格转义、录音清单、UART 帧。
 */

/** 把字符串渲染为 C 字符串字面量（含双引号）。调用前字段已禁止控制字符，因此只需 JSON 转义。 */
export function cString(s) {
  return JSON.stringify(String(s))
}

/** 清洗要放进 C 块注释的文本，防止提前闭合 `*\/`。 */
export function cComment(s) {
  return String(s).replace(/\*\//g, '* /')
}

/** 清洗要放进 Markdown 表格单元格的文本。 */
export function escapeCell(s) {
  return String(s).replace(/\|/g, '\\|')
}

/** 曲目号 -> 四位补零文件名，如 1 -> "0001"。 */
export function padTrack(track) {
  return String(track).padStart(4, '0')
}

/** 曲目号 -> SD 卡相对路径，如 1 -> "mp3/0001.mp3"。 */
export function trackAudioPath(track) {
  return `mp3/${padTrack(track)}.mp3`
}

/** 命令号 -> 假定 UART 行帧（含结尾换行）。 */
export function uartLineFor(id) {
  return `CMD:${id}\n`
}

/** 字符串的十六进制字节表示，如 "CMD:1\n" -> "43 4D 44 3A 31 0A"。 */
export function uartHexFor(line) {
  return [...Buffer.from(line, 'utf8')].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')
}

/** 动作的中文摘要（用于 md/注释/日志说明）。 */
export function describeAction(action) {
  if (action.type === 'none') return '仅回复，不联网'
  if (action.type === 'onenet_service') return `OneNET 服务 ${action.identifier}`
  if (action.type === 'onenet_desired') return `OneNET 期望属性 ${action.property}=${formatNumber(action.value)}`
  return '未知动作'
}

/** 数字的紧凑文本（整数不带小数点，浮点按 JS 最短表示，如 0.2、-1.2、0）。 */
export function formatNumber(v) {
  return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6)))
}

/**
 * 录音清单：曲目号 ↔ 用途/标题/播报文本，供按 SD 卡 mp3/NNNN.mp3 录音。
 * 曲目来源：bootTrack（开机播报）、prompts（提示音）、commands[].replyTrack>0（命令回复）；同号合并。
 */
export function buildPromptsMarkdown(config, { id, targetName, createdAt, targetId, audioNote }) {
  /** @type {Map<number, {uses:string[], titles:string[], texts:string[]}>} */
  const tracks = new Map()
  const add = (track, use, title, text) => {
    if (!Number.isInteger(track) || track < 1 || track > 2999) return
    if (!tracks.has(track)) tracks.set(track, { uses: [], titles: [], texts: [] })
    const t = tracks.get(track)
    if (!t.uses.includes(use)) t.uses.push(use)
    if (!t.titles.includes(title)) t.titles.push(title)
    if (!t.texts.includes(text)) t.texts.push(text)
  }
  const boot = config.hardware.bootTrack
  const bootPrompt = config.prompts.find((p) => p.id === boot)
  if (!bootPrompt) {
    add(
      boot,
      '开机启动曲目',
      '开机曲目',
      '（该曲目不在提示音列表中：请自备开机音频，或把 bootTrack 设为 0 关闭开机播报）',
    )
  }
  for (const p of config.prompts) {
    add(p.id, p.id === boot ? '开机启动曲目 / 提示音' : '提示音', p.title, p.text)
  }
  for (const c of config.commands) {
    if (c.replyTrack > 0) add(c.replyTrack, '命令回复', `「${c.phrase}」`, c.replyText || '（未填写回复文本）')
  }
  const sorted = [...tracks.entries()].sort((a, b) => a[0] - b[0])
  const lines = []
  lines.push(`# 录音清单 — ${config.parkName}`)
  lines.push('')
  lines.push(`- 产物 ID：\`${id}\``)
  lines.push(`- 目标：${targetName}（\`${targetId}\`）`)
  lines.push(`- 生成时间（UTC）：${createdAt}`)
  lines.push(`- 曲目总数：${sorted.length}`)
  lines.push('')
  lines.push('## SD 卡目录约定')
  lines.push('')
  lines.push('- 曲目 N 对应 SD 卡根目录 `mp3/` 下的四位补零文件名：`mp3/NNNN.mp3`（如曲目 1 → `mp3/0001.mp3`，曲目 12 → `mp3/0012.mp3`）。')
  lines.push('- 格式建议：MP3，44.1 kHz，单声道或立体声，比特率 64–128 kbps；单条建议不超过 20 秒。')
  lines.push('- `replyTrack = 0` 的命令不播报，不占曲目；同一曲目被多处引用时只需录一条音频。')
  if (audioNote) lines.push(`- ${audioNote}`)
  lines.push('')
  lines.push('## 曲目表')
  lines.push('')
  lines.push('| 曲目 | SD 卡文件 | 用途 | 标题 / 触发 | 播报文本（请照此录音） |')
  lines.push('|---:|---|---|---|---|')
  for (const [track, t] of sorted) {
    const cells = [
      String(track),
      `\`${trackAudioPath(track)}\``,
      t.uses.join(' / '),
      t.titles.join(' / '),
      t.texts.join(' / '),
    ].map((c) => (c.startsWith('`') ? c : escapeCell(c)))
    lines.push(`| ${cells.join(' | ')} |`)
  }
  for (const [track, t] of sorted) {
    if (t.texts.length > 1) {
      lines.push('')
      lines.push(`> 注意：曲目 ${track} 被 ${t.texts.length} 条不同文本共用（${t.titles.join('、')}），录音时只能选一条，建议回到配置里改开曲目号。`)
    }
  }
  lines.push('')
  return lines.join('\n')
}
