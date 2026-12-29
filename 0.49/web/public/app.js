'use strict'

/* 0.49 平衡机器狗网页控制台前端（无依赖，零构建）。 parkName / park_voice_* 为兼容旧接口的字段名。 */

const $ = (id) => document.getElementById(id)
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel))

const SPEED_LEVELS = [0, 0.2, -0.2, 0.4, -0.4, 0.6, -0.6, 0.8, -0.8, 1.2, -1.2, 1.4, -1.4, 1.6, -1.6, 1.8, -1.8]
const FIELD_DEFS = [
  ['state', '状态'], ['speed', '速度指令'], ['pitch', '俯仰 pitch°'], ['roll', '横滚 roll°'], ['yaw', '偏航 yaw°'], ['gz', '角速度 gz'],
  ['servo1_angle', '舵机1 °'], ['servo2_angle', '舵机2 °'], ['motor_l', '左电机'], ['motor_r', '右电机'], ['enc_l', '左编码器'], ['enc_r', '右编码器'],
  ['led_on', 'LED'], ['led_color', 'LED 颜色'], ['led_brightness', '亮度'], ['magnet_on', '磁吸'], ['uptime', '运行时间 s'], ['sw1', '按键1'], ['sw2', '按键2'],
]

let STATUS = null
let CURRENT = null
let forceMock = localStorage.getItem('park.forceMock') === '1'
let armed = false
let holding = null
let desiredChain = Promise.resolve()
let desiredEpoch = 0
let estopBusy = false
let autoTimer = null
let jobTimer = null
let defaultVoiceCfg = null
let targets = []

/* ───────────────────────── 基础工具 ───────────────────────── */

function api(method, url, body) {
  const opt = { method, headers: {} }
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json'
    opt.body = JSON.stringify(body)
  }
  return fetch(url, opt)
    .then(async (r) => {
      let j = null
      try { j = await r.json() } catch { j = null }
      if (!j || typeof j !== 'object') j = { ok: false, code: 'BAD_RESPONSE', msg: `服务返回非 JSON（HTTP ${r.status}）` }
      return Object.assign({ httpStatus: r.status }, j)
    })
    .catch((e) => ({ httpStatus: 0, ok: false, code: 'NETWORK', msg: '本地服务不可达：' + e.message }))
}

function q(url) {
  if (!forceMock || url.includes('mode=')) return url
  return url + (url.includes('?') ? '&' : '?') + 'mode=mock'
}

function el(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined && text !== null) e.textContent = String(text)
  return e
}

function inputEl(type, value, cls) {
  const i = document.createElement('input')
  i.type = type
  if (value !== undefined && value !== null) i.value = String(value)
  if (cls) i.className = cls
  return i
}

function selectEl(options, value, cls) {
  const s = document.createElement('select')
  if (cls) s.className = cls
  for (const [v, label] of options) {
    const o = document.createElement('option')
    o.value = v
    o.textContent = label
    s.appendChild(o)
  }
  if (value !== undefined && value !== null && options.some(([v]) => String(v) === String(value))) s.value = String(value)
  return s
}

function labeled(text, input) {
  const l = el('label')
  l.append(document.createTextNode(text), input)
  return l
}

function log(kind, title, detail) {
  const list = $('logList')
  if (!list) return
  const empty = list.querySelector('.empty')
  if (empty) list.innerHTML = ''
  const d = new Date()
  const ts = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
  const item = el('div', 'log-item ' + kind)
  const t = el('span', 't', ts)
  const m = el('div', 'm')
  const b = el('b', '', title)
  const dd = el('div', 'd', detail || '')
  m.append(b, dd)
  item.append(t, m)
  list.prepend(item)
  while (list.children.length > 120) list.lastElementChild.remove()
}

function confirmDialog(title, message, okText = '确认') {
  return new Promise((resolve) => {
    $('modalTitle').textContent = title
    $('modalMsg').textContent = message
    $('modalOk').textContent = okText
    $('modal').hidden = false
    const onKey = (e) => { if (e.key === 'Escape') done(false) }
    const done = (v) => {
      $('modal').hidden = true
      $('modalOk').onclick = null
      $('modalCancel').onclick = null
      document.removeEventListener('keydown', onKey)
      resolve(v)
    }
    $('modalOk').onclick = () => done(true)
    $('modalCancel').onclick = () => done(false)
    document.addEventListener('keydown', onKey)
    $('modalCancel').focus()
  })
}

/* ───────────────────────── 状态与属性显示 ───────────────────────── */

function speedLabel(v) {
  if (v === 0) return '0 停止'
  const a = Math.abs(v)
  if (a <= 0.8) return `${v > 0 ? '+' : ''}${v} ${v > 0 ? '前进' : '后退'}`
  return `${v > 0 ? '+' : ''}${v} ${v > 0 ? '左转' : '右转'}`
}

function fmtValue(key, v) {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'object') return JSON.stringify(v)
  if (key === 'led_color' && typeof v === 'number') return '#' + (Number(v) >>> 0).toString(16).padStart(6, '0')
  if ((key === 'pitch' || key === 'roll' || key === 'yaw' || key === 'gz') && typeof v === 'number') return (Math.round(v * 100) / 100).toString()
  return String(v)
}

function makeCard(key, label, value) {
  const card = el('div', 'vcard')
  card.dataset.key = key
  card.append(el('div', 'k', label))
  const vEl = el('div', 'v', fmtValue(key, value))
  if (key === 'state') vEl.classList.add('state-' + String(value).replace(/[^A-Za-z0-9_-]/g, '_'))
  card.append(vEl)
  return card
}

function renderValues(values) {
  const grid = $('valueGrid')
  grid.innerHTML = ''
  if (!values || typeof values !== 'object') {
    grid.append(el('div', 'empty', '无数据'))
    return
  }
  const shown = new Set()
  for (const [key, label] of FIELD_DEFS) {
    if (!(key in values)) continue
    shown.add(key)
    grid.append(makeCard(key, label, values[key]))
  }
  for (const k of Object.keys(values)) {
    if (!shown.has(k)) grid.append(makeCard(k, k, values[k]))
  }
}

async function refreshProperty(silent = false) {
  const r = await api('GET', q('/api/onenet/property'))
  if (!r.ok) {
    if (!silent) log('err', '读取属性失败', `code=${r.code ?? '?'} ${r.msg || ''}`)
    return r
  }
  renderValues(r.values)
  if (!silent) {
    const extra = r.retriedWithServerClock ? ' · 鉴权失败后已按平台 Date 校正时钟重试' : ''
    log('info', '属性回读完成', `${r.mode === 'live' ? '真机' : '模拟'} · state=${r.values?.state ?? '?'} speed=${r.values?.speed ?? '?'}${extra}`)
  }
  return r
}

/* ───────────────────────── 写操作结果判定 ───────────────────────── */

function reportWrite(title, r, opts = {}) {
  if (!r || r.httpStatus >= 400) {
    log('err', title, `[${r?.code || r?.httpStatus || '?'}] ${r?.msg || '请求失败'}`)
    return false
  }
  if (!r.ok) {
    log('err', title, `OneNET code=${r.code ?? '?'} ${r.msg || ''}${r.retriedWithServerClock ? ' · 已按 Date 重试' : ''}`)
    return false
  }
  const rb = r.readback
  if (r.executed === false) {
    log('warn', title, `平台已受理(code=${r.code})，但车端应答 ok:false（设备可能处于手机蓝牙直控 / 拒绝执行）—— 未执行，以回读为准`)
    if (rb && rb.ok) renderValues(rb.values)
    return false
  }
  let note = `平台受理 code=${r.code}`
  if (r.retriedWithServerClock) note += ' · 鉴权失败后已按平台 Date 校正时钟重试'
  if (rb && rb.ok) {
    renderValues(rb.values)
    if (opts.expectSpeed !== undefined) {
      const got = Number(rb.values?.speed)
      if (Number.isFinite(got) && Math.abs(got - opts.expectSpeed) > 1e-6) {
        log('warn', title, `${note}；回读 speed=${got}，与下发 ${opts.expectSpeed} 不一致（可能蓝牙直控中，或状态上报尚未刷新）`)
        return false
      }
      note += `；回读 speed=${Number.isFinite(got) ? got : '?'} ✓`
    } else {
      note += `；回读 state=${rb.values?.state ?? '?'} speed=${rb.values?.speed ?? '?'}`
      if (r.data && r.data.ok === true) note += '；车端 ok:true'
    }
  } else if (rb) {
    note += `；回读失败：${rb.msg || rb.code || ''}`
    log('warn', title, `${note}（无回读证据，未确认生效）`)
    return false
  } else if (r.data && r.data.ok === true) {
    note += '；车端 ok:true'
  }
  log('ok', title, note)
  return true
}

/* ───────────────────────── 状态刷新 ───────────────────────── */

async function refreshStatus(silent = false) {
  const r = await api('GET', '/api/status')
  if (!r.ok) {
    if (!silent) log('err', '读取服务状态失败', r.msg || r.code || '')
    return
  }
  STATUS = r
  renderStatus()
  if (!silent) log('info', '服务状态已刷新', r.defaultMode === 'live' ? `真机模式 · 产品 ${r.config?.productId || ''}` : '模拟车模式')
}

function renderStatus() {
  const s = STATUS
  if (!s) return
  const live = s.defaultMode === 'live' && !forceMock
  const badge = $('modeBadge')
  badge.textContent = live ? '真机 LIVE' : s.defaultMode === 'live' ? 'LIVE → 强制模拟' : '模拟 MOCK'
  badge.className = 'badge ' + (live ? 'badge-live' : 'badge-mock')
  $('mockBanner').hidden = live
  $('forceMock').checked = forceMock
  $('mockBleToggle').checked = !!s.mock?.ble

  targets = s.targets || []
  const sel = $('vTarget')
  const cur = sel.value
  sel.innerHTML = ''
  for (const t of targets) {
    const o = el('option', '', `${t.name}（${t.flashable ? '可生成并烧录' : '仅配置包'}）`)
    o.value = t.id
    sel.append(o)
  }
  if (cur && targets.some((t) => t.id === cur)) sel.value = cur
  renderTargetDesc()

  fillPorts(s.serial?.ports || [])
}

/* ───────────────────────── 运动控制 ───────────────────────── */

function sendDesired(params) {
  if (estopBusy) return Promise.resolve({ ok: false, httpStatus: 0, code: 'ESTOP_BUSY', msg: '急停进行中，未下发' })
  const epoch = desiredEpoch
  const url = q('/api/onenet/desired')
  const run = desiredChain.then(() => {
    if (epoch !== desiredEpoch) return { ok: false, httpStatus: 0, code: 'CANCELLED_BY_ESTOP', msg: '已被急停取消，未下发', cancelled: true }
    return api('POST', url, { params, confirm: true })
  })
  desiredChain = run.catch(() => {})
  return run
}

function updateHoldButtons() {
  $$('#holdGrid .hold').forEach((b) => {
    b.disabled = !armed || holding !== null || estopBusy
  })
}

async function holdPress(level, btn) {
  if (!armed || holding !== null) return
  holding = level
  updateHoldButtons()
  btn.classList.add('active')
  log('tx', '按住移动', `下发 speed=${level}（${speedLabel(level)}）`)
  const r = await sendDesired({ speed: level })
  reportWrite(`按住移动 speed=${level}`, r, { expectSpeed: level })
}

function holdRelease(reason) {
  if (holding === null) return
  holding = null
  $$('#holdGrid .hold').forEach((b) => b.classList.remove('active'))
  updateHoldButtons()
  log('tx', `松手停止（${reason}）`, '补发 speed=0')
  sendDesired({ speed: 0 }).then((r) => reportWrite(`松手停止（${reason}）`, r, { expectSpeed: 0 }))
}

function cancelHeld(reason) {
  if (holding === null) return
  holding = null
  $$('#holdGrid .hold').forEach((b) => b.classList.remove('active'))
  log('warn', `已取消按住（${reason}）`, '未再排入 speed 指令')
}

function bindHoldButtons() {
  for (const btn of $$('#holdGrid .hold')) {
    const level = Number(btn.dataset.speed)
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      if (e.button !== undefined && e.button !== 0) return
      holdPress(level, btn)
    })
    btn.addEventListener('pointerup', (e) => { e.preventDefault(); holdRelease('pointerup') })
    btn.addEventListener('pointerleave', () => holdRelease('pointerleave'))
    btn.addEventListener('pointercancel', () => holdRelease('pointercancel'))
    btn.addEventListener('contextmenu', (e) => e.preventDefault())
  }
  $('armHold').addEventListener('change', () => {
    armed = $('armHold').checked
    if (!armed) {
      holdRelease('解除安全确认')
      log('info', '已解除按住移动授权', '移动按钮已禁用')
    } else {
      log('info', '已确认安全，允许按住移动', '松手 / 移出 / 失焦 / 切后台会自动下发 speed=0')
    }
    updateHoldButtons()
  })
  window.addEventListener('blur', () => holdRelease('窗口失焦'))
  document.addEventListener('visibilitychange', () => { if (document.hidden) holdRelease('页面切到后台') })
  window.addEventListener('pagehide', () => {
    if (estopBusy || (!armed && holding === null)) return
    holding = null
    try {
      const blob = new Blob([JSON.stringify({ params: { speed: 0 }, confirm: true })], { type: 'application/json' })
      navigator.sendBeacon(q('/api/onenet/desired'), blob)
      log('tx', '离开页面', '已通过 sendBeacon 补发 speed=0')
    } catch { /* 页面已在卸载，无从重试 */ }
  })
}

function bindControlButtons() {
  $('btnReadProperty').onclick = () => refreshProperty(false)

  $('btnStopSpeed').onclick = async () => {
    if (!(await confirmDialog('停止小车（speed=0）', '将向小车下发 speed=0（仅停止移动指令，不切换状态、不替代急停）。确认？', '下发停止'))) return
    log('tx', '停止 speed=0', '已确认')
    const r = await sendDesired({ speed: 0 })
    reportWrite('停止 speed=0', r, { expectSpeed: 0 })
  }

  $('btnEmergencyStop').onclick = async () => {
    if (estopBusy) return
    if (!(await confirmDialog('急停（stop 服务）', '急停会清除运动指令并刹车，是云端最直接的停车手段。确认执行？', '急停'))) return
    log('tx', '急停 stop 服务', '已确认')
    desiredEpoch += 1
    estopBusy = true
    cancelHeld('急停')
    updateHoldButtons()
    let r
    try {
      r = await api('POST', q('/api/onenet/service'), { identifier: 'stop', confirm: true })
      reportWrite('急停 stop', r, { expectOkTrue: true })
    } finally {
      estopBusy = false
      updateHoldButtons()
    }
    if (!r || r.httpStatus >= 400 || !r.ok || r.executed === false) {
      log('warn', '急停未确认成功，补发 speed=0', '若车辆仍在线请立即检查；急停失败不等于已停车')
      sendDesired({ speed: 0 }).then((rr) => reportWrite('急停失败后补发 speed=0', rr, { expectSpeed: 0 }))
    }
  }

  $('btnStand').onclick = async () => {
    if (!(await confirmDialog('起立（stand 服务）', '起立会让小车从蹲姿切换到平衡状态，请确认周围安全、车身已放稳。确认？', '起立'))) return
    log('tx', '起立 stand 服务', '已确认')
    const r = await api('POST', q('/api/onenet/service'), { identifier: 'stand', confirm: true })
    reportWrite('起立 stand', r, { expectOkTrue: true })
  }

  $('btnCalibrate').onclick = async () => {
    if (!(await confirmDialog('标定（calibrate 服务）', '标定会重新采集传感器零位，执行期间请勿触碰小车。确认？', '开始标定'))) return
    log('tx', '标定 calibrate 服务', '已确认')
    const r = await api('POST', q('/api/onenet/service'), { identifier: 'calibrate', confirm: true })
    reportWrite('标定 calibrate', r, { expectOkTrue: true })
  }

  $('btnClearLog').onclick = () => { $('logList').innerHTML = '<div class="empty">暂无操作。</div>' }

  $('autoRefresh').onchange = () => {
    clearInterval(autoTimer)
    autoTimer = null
    if ($('autoRefresh').checked) {
      autoTimer = setInterval(() => refreshProperty(true), 2000)
      refreshProperty(true)
    }
  }

  $('forceMock').onchange = async () => {
    forceMock = $('forceMock').checked
    localStorage.setItem('park.forceMock', forceMock ? '1' : '0')
    renderStatus()
    log('info', '模式切换', forceMock ? '已开启强制模拟车（不访问真机）' : '使用默认模式')
  }

  $('btnRefreshAll').onclick = async () => {
    await refreshStatus(false)
    await refreshProperty(false)
  }
}

/* ───────────────────────── 参数与配平 ───────────────────────── */

async function callService(identifier, payload, confirm) {
  const body = { identifier }
  if (payload !== undefined) body.payload = payload
  if (confirm !== undefined) body.confirm = confirm
  return api('POST', q('/api/onenet/service'), body)
}

function bindParams() {
  $('btnParamGet').onclick = async () => {
    const r = await callService('param_get')
    if (r.httpStatus >= 400 || !r.ok) { log('err', '读取参数失败', `[${r.code ?? r.httpStatus}] ${r.msg || ''}`); return }
    if (r.executed === false) { log('warn', '读取参数被拒绝', '车端应答 ok:false（设备可能处于手机蓝牙直控）'); return }
    if (r.parseError) log('warn', '参数 values 解析有提醒', r.parseError)
    $('paramText').value = JSON.stringify(r.values ?? {}, null, 2)
    log('ok', '参数已读取', `data.values 解码层数=${r.encodedLayers ?? '?'}，键数=${r.values && typeof r.values === 'object' ? Object.keys(r.values).length : 0}`)
  }

  $('btnParamSet').onclick = async () => {
    let obj
    try { obj = JSON.parse($('paramText').value) } catch (e) { log('err', '参数 JSON 无法解析', e.message); return }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { log('err', '参数必须是 JSON 对象', '例如 { "bal_kp": 40 }'); return }
    if (!(await confirmDialog('写入参数（param_set）', `将把 ${Object.keys(obj).length} 项参数写入车端控制器（不落盘，掉电不保存）。确认？`, '写入参数'))) return
    log('tx', '写入参数 param_set', `${Object.keys(obj).length} 项`)
    const r = await callService('param_set', obj, true)
    reportWrite('写入参数 param_set', r)
  }

  $('btnParamSave').onclick = async () => {
    if (!(await confirmDialog('保存参数（param_save）', '将让车端把当前参数写入持久存储（掉电保留）。确认？', '保存参数'))) return
    log('tx', '保存参数 param_save', '已确认')
    const r = await callService('param_save', undefined, true)
    reportWrite('保存参数 param_save', r, { expectOkTrue: true })
  }

  $('btnTrimGet').onclick = async () => {
    const r = await callService('trim_get')
    if (r.httpStatus >= 400 || !r.ok) { log('err', '读取配平失败', `[${r.code ?? r.httpStatus}] ${r.msg || ''}`); return }
    if (r.executed === false) { log('warn', '读取配平被拒绝', '车端应答 ok:false（设备可能处于手机蓝牙直控）'); return }
    $('trimView').textContent = JSON.stringify(r.values ?? {}, null, 2)
    log('ok', '配平表已读取', `解码层数=${r.encodedLayers ?? '?'}`)
  }

  $('btnTrimRecord').onclick = async () => {
    if (!(await confirmDialog('记录一个配平点（trim_record）', '将让车端记录当前姿态为一个配平采样点，请保持小车静止、支撑稳定。确认？', '记录'))) return
    log('tx', '记录配平点 trim_record', '已确认')
    reportWrite('记录配平点 trim_record', await callService('trim_record', undefined, true), { expectOkTrue: true })
  }

  $('btnTrimSave').onclick = async () => {
    if (!(await confirmDialog('保存配平表（trim_save）', '将把配平表写入车端持久存储。确认？', '保存配平表'))) return
    log('tx', '保存配平表 trim_save', '已确认')
    reportWrite('保存配平表 trim_save', await callService('trim_save', undefined, true), { expectOkTrue: true })
  }

  $('btnTrimClear').onclick = async () => {
    if (!(await confirmDialog('清除配平点（trim_clear）', '将清空车端已记录的配平点（保留参考角与零点）。清除后需要重新记录/标定，确认？', '清除配平点'))) return
    log('tx', '清除配平点 trim_clear', '已确认')
    reportWrite('清除配平点 trim_clear', await callService('trim_clear', undefined, true), { expectOkTrue: true })
  }
}

/* ───────────────────────── 语音模块配置 ───────────────────────── */

function targetById(id) { return targets.find((t) => t.id === id) || null }

function renderTargetDesc() {
  const box = $('targetDesc')
  const t = targetById($('vTarget').value)
  box.innerHTML = ''
  if (!t) { box.textContent = '无可用生成目标'; return }
  const b = el('b', '', t.name + ' · ')
  const statusText = t.status === 'compile-verified' ? '已实际编译验证' : t.status === 'config-only' ? '仅配置包（需厂商平台生成固件）' : String(t.status || '')
  const s = el('span', '', `${statusText}｜${t.description || ''}${t.flashNote ? '｜' + t.flashNote : ''}`)
  box.append(b, s)
}

function nextPromptId() {
  const ids = collectPromptRows().map((p) => p.id).filter((n) => Number.isFinite(n))
  return ids.length ? Math.max(...ids) + 1 : 1
}
function nextCmdId() {
  const ids = collectCommandRows().map((c) => c.id).filter((n) => Number.isFinite(n))
  return ids.length ? Math.min(255, Math.max(...ids) + 1) : 1
}

function addPromptRow(p = {}) {
  const row = el('div', 'item-row prompt-row')
  const fields = el('div', 'fields')
  const idIn = inputEl('number', p.id ?? nextPromptId(), 'p-id')
  idIn.min = 1; idIn.max = 2999
  const titleIn = inputEl('text', p.title ?? '', 'p-title')
  titleIn.maxLength = 24; titleIn.placeholder = '例如：欢迎语'
  const textIn = inputEl('text', p.text ?? '', 'p-text grow')
  textIn.maxLength = 120; textIn.placeholder = '播报给游客的文本（写入 prompts.md，供音轨/播报使用）'
  fields.append(labeled('编号', idIn), labeled('标题', titleIn), labeled('播报文本', textIn))
  const foot = el('div', 'row')
  const del = el('button', 'btn btn-small btn-ghost del', '删除文案')
  del.type = 'button'
  del.onclick = () => row.remove()
  foot.append(del)
  row.append(fields, foot)
  $('promptRows').append(row)
}

function collectPromptRows() {
  return $$('#promptRows .prompt-row').map((row) => ({
    id: Number(row.querySelector('.p-id').value),
    title: row.querySelector('.p-title').value.trim(),
    text: row.querySelector('.p-text').value.trim(),
  }))
}

function renderActionExtra(type, initial, container) {
  container.innerHTML = ''
  if (type === 'onenet_service') {
    const sel = selectEl([['stop', '急停 stop'], ['stand', '起立 stand'], ['calibrate', '标定 calibrate']], initial.identifier || 'stop', 'c-action-service')
    container.append(labeled('服务', sel))
  } else if (type === 'onenet_desired') {
    const propSel = selectEl([['speed', 'speed（移动档位）'], ['led_on', 'led_on（灯）'], ['led_color', 'led_color（颜色）'], ['magnet_on', 'magnet_on（磁吸）']], initial.property || 'speed', 'c-action-prop')
    const valWrap = el('div', 'cmd-action-fields')
    valWrap.style.flex = '1'
    const renderVal = () => {
      valWrap.innerHTML = ''
      const prop = propSel.value
      if (prop === 'speed') {
        const opts = SPEED_LEVELS.map((v) => [String(v), speedLabel(v)])
        const def = initial.property === 'speed' && initial.value !== undefined ? initial.value : 0.2
        const sel = selectEl(opts, def, 'c-action-value')
        valWrap.append(labeled('speed 值', sel))
      } else if (prop === 'led_on' || prop === 'magnet_on') {
        const def = initial.property === prop ? initial.value : 0
        const sel = selectEl([['0', '0 关'], ['1', '1 开']], def, 'c-action-value')
        valWrap.append(labeled(prop + ' 值', sel))
      } else {
        const def = initial.property === prop && initial.value !== undefined ? initial.value : 16777215
        const inp = inputEl('number', def, 'c-action-value')
        inp.min = 0; inp.max = 16777215; inp.step = 1
        valWrap.append(labeled('led_color 十进制', inp))
      }
    }
    propSel.addEventListener('change', renderVal)
    valWrap.style.minWidth = '140px'
    container.append(labeled('属性', propSel), valWrap)
    renderVal()
  }
}

function addCommandRow(c = {}) {
  const row = el('div', 'item-row cmd-row')
  const fields = el('div', 'fields')
  const idIn = inputEl('number', c.id ?? nextCmdId(), 'c-id')
  idIn.min = 1; idIn.max = 255
  const phraseIn = inputEl('text', c.phrase ?? '', 'c-phrase')
  phraseIn.maxLength = 32; phraseIn.placeholder = '语音模块识别到的短语'
  const replyIn = inputEl('text', c.replyText ?? '', 'c-reply')
  replyIn.maxLength = 120; replyIn.placeholder = '车端/终端播报回复（可留空）'
  const trackIn = inputEl('number', c.replyTrack ?? 0, 'c-track')
  trackIn.min = 0; trackIn.max = 2999
  fields.append(labeled('指令编号', idIn), labeled('识别短语', phraseIn), labeled('回复文本', replyIn), labeled('回复音轨号(0=不播)', trackIn))

  const actionWrap = el('div', 'cmd-action-fields')
  const typeSel = selectEl([['none', '仅播报（无动作）'], ['onenet_service', 'OneNET 服务调用'], ['onenet_desired', 'OneNET 期望值写入']], c.action?.type || 'none', 'c-action-type')
  actionWrap.append(labeled('动作类型', typeSel))
  const extra = el('div', 'cmd-action-fields')
  extra.style.flex = '1'
  const initial = c.action ? Object.assign({}, c.action) : { type: 'none' }
  const sync = () => renderActionExtra(typeSel.value, initial, extra)
  typeSel.addEventListener('change', sync)
  sync()
  actionWrap.append(extra)

  const foot = el('div', 'row')
  const del = el('button', 'btn btn-small btn-ghost del', '删除指令')
  del.type = 'button'
  del.onclick = () => row.remove()
  foot.append(del)
  row.append(fields, actionWrap, foot)
  $('commandRows').append(row)
}

function collectCommandRows() {
  return $$('#commandRows .cmd-row').map((row) => {
    const type = row.querySelector('.c-action-type').value
    const action = { type }
    if (type === 'onenet_service') {
      action.identifier = row.querySelector('.c-action-service').value
    } else if (type === 'onenet_desired') {
      action.property = row.querySelector('.c-action-prop').value
      action.value = Number(row.querySelector('.c-action-value').value)
    }
    return {
      id: Number(row.querySelector('.c-id').value),
      phrase: row.querySelector('.c-phrase').value.trim(),
      replyText: row.querySelector('.c-reply').value.trim(),
      replyTrack: Number(row.querySelector('.c-track').value),
      action,
    }
  })
}

function collectVoiceConfig() {
  return {
    parkName: $('vParkName').value.trim(),
    target: $('vTarget').value,
    wakeWord: $('vWakeWord').value.trim(),
    wifi: { ssid: $('vWifiSsid').value, password: $('vWifiPass').value },
    productId: $('vProductId').value.trim(),
    deviceName: $('vDeviceName').value.trim(),
    productAccessKey: $('vAccessKey').value.trim(),
    hardware: {
      voiceUart: { rxPin: Number($('vUartRx').value), txPin: Number($('vUartTx').value), baud: Number($('vUartBaud').value) },
      mp3: { txPin: Number($('vMp3Tx').value), volume: Number($('vMp3Vol').value) },
      bootTrack: Number($('vBootTrack').value),
    },
    prompts: collectPromptRows(),
    commands: collectCommandRows(),
  }
}

function fillVoiceForm(cfg) {
  if (!cfg) return
  const sel = $('vTarget')
  if ([...sel.options].some((o) => o.value === cfg.target)) sel.value = cfg.target
  renderTargetDesc()
  $('vParkName').value = cfg.parkName ?? ''
  $('vWakeWord').value = cfg.wakeWord ?? ''
  $('vWifiSsid').value = cfg.wifi?.ssid ?? ''
  $('vWifiPass').value = cfg.wifi?.password ?? ''
  $('vProductId').value = cfg.productId ?? ''
  $('vDeviceName').value = cfg.deviceName ?? ''
  $('vAccessKey').value = cfg.productAccessKey ?? ''
  $('vUartRx').value = cfg.hardware?.voiceUart?.rxPin ?? 18
  $('vUartTx').value = cfg.hardware?.voiceUart?.txPin ?? 17
  const baud = String(cfg.hardware?.voiceUart?.baud ?? 9600)
  if ([...$('vUartBaud').options].some((o) => o.value === baud)) $('vUartBaud').value = baud
  $('vMp3Tx').value = cfg.hardware?.mp3?.txPin ?? 5
  $('vMp3Vol').value = cfg.hardware?.mp3?.volume ?? 25
  $('vBootTrack').value = cfg.hardware?.bootTrack ?? 1
  $('promptRows').innerHTML = ''
  for (const p of cfg.prompts || []) addPromptRow(p)
  $('commandRows').innerHTML = ''
  for (const c of cfg.commands || []) addCommandRow(c)
  $('validateResult').innerHTML = ''
}

async function loadVoiceDefaults() {
  const r = await api('GET', '/api/voice/defaults')
  if (!r.ok) { log('err', '读取默认语音配置失败', r.msg || r.code || ''); return }
  defaultVoiceCfg = r.config
  fillVoiceForm(r.config)
}

function renderValidate(r) {
  const box = $('validateResult')
  box.innerHTML = ''
  if (r.ok) {
    box.append(el('div', 'ok', '✓ 配置校验通过'))
    const w = r.warnings || r.value?.warnings
    if (Array.isArray(w) && w.length) {
      const ul = el('ul')
      for (const x of w) ul.append(el('li', '', typeof x === 'string' ? x : JSON.stringify(x)))
      box.append(el('div', 'hint', '提醒（不阻止生成）：'), ul)
    }
    return
  }
  const errs = r.errors || []
  box.append(el('div', 'bad', `✗ 配置有 ${errs.length || 1} 项错误：`))
  const ul = el('ul')
  for (const e of errs) ul.append(el('li', '', `${e.path ?? 'config'}: ${e.message ?? JSON.stringify(e)}`))
  box.append(ul)
}

function metaSpan(label, value) {
  const s = el('span')
  s.append(document.createTextNode(label + ' '), el('b', '', value))
  return s
}

function renderManifest(m) {
  const box = $('manifestView')
  box.innerHTML = ''
  const meta = el('div', 'meta')
  meta.append(metaSpan('编号', m.id), metaSpan('目标', m.target), metaSpan('名称', m.parkName), metaSpan('创建', m.createdAt))
  box.append(meta)

  const tags = el('div', 'row')
  tags.append(el('span', 'tag ' + (m.flashable ? 'tag-ok' : 'tag-config'), m.flashable ? '可编译烧录（PlatformIO）' : '仅配置包 · 需厂商平台生成固件'))
  if (m.status) tags.append(el('span', 'hint', '状态：' + m.status))
  box.append(tags)

  const actions = el('div', 'row')
  const dl = el('a', 'btn btn-primary', '下载 ZIP')
  dl.href = `/api/voice/artifacts/${encodeURIComponent(m.id)}/download`
  dl.setAttribute('download', `${m.id}.zip`)
  actions.append(dl)
  box.append(actions)
  box.append(el('p', 'hint', 'ZIP 含完整生成物（源码 / prompts.md / manifest.json），不含 OneNET 凭据的明文回显；AccessKey 只写在本机生成的固件配置头文件中。'))

  if (Array.isArray(m.warnings) && m.warnings.length) {
    box.append(el('h4', '', '待实测 / 注意事项'))
    const ul = el('ul', 'warn-list')
    for (const w of m.warnings) ul.append(el('li', '', typeof w === 'string' ? w : JSON.stringify(w)))
    box.append(ul)
  }

  box.append(el('h4', '', `文件清单（${(m.files || []).length}）`))
  const table = el('table', 'files')
  const head = el('tr')
  for (const h of ['文件', '字节', 'SHA-256']) head.append(el('th', '', h))
  table.append(el('thead'))
  table.tHead.append(head)
  const tb = el('tbody')
  for (const f of m.files || []) {
    const tr = el('tr')
    tr.append(el('td', '', f.path), el('td', '', f.size), el('td', '', String(f.sha256 || '').slice(0, 16) + '…'))
    tr.querySelectorAll('td')[2].title = f.sha256 || ''
    tb.append(tr)
  }
  table.append(tb)
  box.append(table)

  $('flashBox').hidden = false
  $('flashLog').hidden = true
  $('flashLog').textContent = ''
  $('flashConfirm').checked = false
  if (!m.flashable) $('flashStatus').textContent = '该目标仅输出配置包，不能由本工具直接烧录。'
  else $('flashStatus').textContent = ''
  updateFlashButton()
}

/* ───────────────────────── 烧录 ───────────────────────── */

function updateFlashButton() {
  const port = $('flashPort').value
  const ok = !!(CURRENT && CURRENT.flashable && port && $('flashConfirm').checked && !jobTimer)
  $('btnFlashStart').disabled = !ok
}

function fillPorts(ports) {
  const sel = $('flashPort')
  if (!sel) return
  const cur = sel.value
  sel.innerHTML = ''
  if (!ports || !ports.length) {
    const o = el('option', '', '— 未发现 USB 串口（请连接语音模块）—')
    o.value = ''
    sel.append(o)
  } else {
    const o0 = el('option', '', '— 选择串口 —')
    o0.value = ''
    sel.append(o0)
    for (const p of ports) {
      const o = el('option', '', `${p.path}（${p.name}）`)
      o.value = p.path
      sel.append(o)
    }
    if (cur && ports.some((p) => p.path === cur)) sel.value = cur
  }
  updateFlashButton()
}

async function refreshPorts() {
  const r = await api('GET', '/api/flash/ports')
  if (!r.ok) { log('err', '读取串口失败', r.msg || r.code || ''); return }
  fillPorts(r.ports || [])
  log('info', '串口列表已刷新', r.ports?.length ? r.ports.map((p) => p.path).join(', ') : '未发现 /dev/cu.usb* 类串口')
}

function stopJobPolling() {
  if (jobTimer) { clearInterval(jobTimer); jobTimer = null }
}

function pollJob(jobId) {
  stopJobPolling()
  let fails = 0
  jobTimer = setInterval(async () => {
    const r = await api('GET', `/api/flash/job/${encodeURIComponent(jobId)}`)
    if (!r.ok) {
      if (++fails >= 3) { stopJobPolling(); $('flashStatus').textContent = '查询烧录任务失败：' + (r.msg || r.code || ''); updateFlashButton() }
      return
    }
    const job = r.job
    const pre = $('flashLog')
    pre.hidden = false
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 24
    pre.textContent = job.lines.length ? job.lines.join('\n') : '（等待烧录输出…）'
    if (atBottom) pre.scrollTop = pre.scrollHeight
    if (job.state === 'running') {
      $('flashStatus').textContent = `烧录中… 已输出 ${job.lines.length} 行`
      return
    }
    stopJobPolling()
    const okJob = job.state === 'success'
    $('flashStatus').textContent = okJob ? `✓ 烧录完成（exit ${job.exitCode}，串口 ${job.port}）` : `✗ 烧录失败（exit ${job.exitCode}）`
    log(okJob ? 'ok' : 'err', okJob ? '语音模块烧录成功' : '语音模块烧录失败', `${job.artifact} → ${job.port} exit=${job.exitCode}`)
    updateFlashButton()
  }, 1200)
}

function bindVoice() {
  $('vTarget').addEventListener('change', () => {
    renderTargetDesc()
    const t = targetById($('vTarget').value)
    if (t && !t.flashable) $('flashStatus').textContent = '当前目标仅输出配置包，不能由本工具直接烧录。'
    else if (!jobTimer) $('flashStatus').textContent = ''
    updateFlashButton()
  })
  $('btnAddPrompt').onclick = () => addPromptRow({})
  $('btnAddCommand').onclick = () => addCommandRow({})
  $('btnVoiceDefaults').onclick = () => {
    if (!defaultVoiceCfg) return
    fillVoiceForm(defaultVoiceCfg)
    log('info', '已载入默认语音配置', '配置修改后记得重新校验 / 生成')
  }
  $('btnVoiceValidate').onclick = async () => {
    const r = await api('POST', '/api/voice/validate', { config: collectVoiceConfig() })
    renderValidate(r)
    log(r.ok ? 'ok' : 'warn', '语音配置校验', r.ok ? '通过' : `${(r.errors || []).length} 项错误`)
  }
  $('btnVoiceGenerate').onclick = async () => {
    const btn = $('btnVoiceGenerate')
    btn.disabled = true
    btn.textContent = '生成中…'
    try {
      const r = await api('POST', '/api/voice/generate', { config: collectVoiceConfig() })
      if (r.ok) {
        CURRENT = r.manifest
        renderManifest(r.manifest)
        $('validateResult').innerHTML = ''
        log('ok', '语音模块代码已生成', `${r.manifest.id} · ${r.manifest.target}`)
        refreshArtifacts()
      } else if (Array.isArray(r.errors)) {
        renderValidate({ ok: false, errors: r.errors })
        log('warn', '生成被拒绝：配置有误', `${r.errors.length} 项`)
      } else {
        log('err', '生成失败', `[${r.code || r.httpStatus}] ${r.msg || ''}`)
      }
    } finally {
      btn.disabled = false
      btn.textContent = '生成语音模块代码'
    }
  }
  $('btnRefreshPorts').onclick = () => refreshPorts()
  $('flashPort').addEventListener('change', updateFlashButton)
  $('flashConfirm').addEventListener('change', updateFlashButton)
  $('btnFlashStart').onclick = async () => {
    if (!CURRENT) return
    const port = $('flashPort').value
    if (!port) return
    if (!(await confirmDialog('确认烧录语音模块', `即将烧录：\n${CURRENT.id}\n目标：${CURRENT.target}\n串口：${port}\n\n烧录会覆盖该串口设备原有固件。请确认接的是语音模块、接线无误，且串口未被其他程序（包括同事的调试）占用。`, '开始烧录'))) return
    log('tx', '开始烧录语音模块', `${CURRENT.id} → ${port}`)
    const r = await api('POST', '/api/flash/start', { id: CURRENT.id, port, confirm: true })
    if (r.httpStatus >= 400 || !r.ok) {
      log('err', '烧录被拒绝/失败', `[${r.code || r.httpStatus}] ${r.msg || ''}`)
      $('flashStatus').textContent = `✗ ${r.msg || r.code || '启动失败'}`
      return
    }
    $('flashLog').hidden = false
    $('flashLog').textContent = ''
    $('flashStatus').textContent = `烧录任务 ${r.jobId} 运行中…`
    log('info', '烧录任务已启动', r.jobId)
    pollJob(r.jobId)
    updateFlashButton()
  }
}

async function refreshArtifacts() {
  const r = await api('GET', '/api/voice/artifacts')
  if (!r.ok) return
  const box = $('artifactList')
  box.innerHTML = ''
  if (!r.artifacts.length) { box.append(el('div', 'empty', '暂无生成物。')); return }
  for (const a of r.artifacts) {
    const row = el('div', 'artifact')
    const left = el('div')
    left.append(el('div', 'id', `${a.id} · ${a.target}`))
    left.append(el('div', 'hint', `${a.parkName || ''} · ${a.createdAt || ''}${a.warnings ? ` · ⚠ ${a.warnings} 条待实测/注意` : ''}`))
    const right = el('div', 'actions')
    right.append(el('span', 'tag ' + (a.flashable ? 'tag-ok' : 'tag-config'), a.flashable ? '可烧录' : '仅配置包'))
    const view = el('button', 'btn btn-small', '查看')
    view.type = 'button'
    view.onclick = async () => {
      const d = await api('GET', `/api/voice/artifacts/${encodeURIComponent(a.id)}`)
      if (d.ok) {
        CURRENT = d.manifest
        renderManifest(d.manifest)
        log('info', '已载入生成物', a.id)
      } else log('err', '载入生成物失败', d.msg || d.code || '')
    }
    const dl = el('a', 'btn btn-small btn-primary', '下载 ZIP')
    dl.href = `/api/voice/artifacts/${encodeURIComponent(a.id)}/download`
    dl.setAttribute('download', `${a.id}.zip`)
    right.append(view, dl)
    row.append(left, right)
    box.append(row)
  }
}

/* ───────────────────────── OneNET 配置 ───────────────────────── */

function bindConfig() {
  $('btnConfigSave').onclick = async () => {
    const body = {}
    const pid = $('cProductId').value.trim()
    const dev = $('cDeviceName').value.trim()
    const pk = $('cProductKey').value.trim()
    const dk = $('cDeviceKey').value.trim()
    const base = $('cApiBase').value.trim()
    if (pid) body.productId = pid
    if (dev) body.deviceName = dev
    if (pk) body.productAccessKey = pk
    if (dk) body.deviceAccessKey = dk
    if (base) body.apiBase = base
    if (!Object.keys(body).length) { log('info', '未填写任何配置项', '留空代表保持原值'); return }
    const r = await api('POST', '/api/config', body)
    if (!r.ok) { log('err', '保存配置失败', `[${r.code || r.httpStatus}] ${r.msg || ''}`); return }
    $('cProductKey').value = ''
    $('cDeviceKey').value = ''
    $('configView').textContent = JSON.stringify(r.config, null, 2)
    log('ok', 'OneNET 配置已保存', `configured=${r.config.configured} source=${r.config.source} keySource=${r.config.keySource || '-'}`)
    await refreshStatus(true)
  }

  $('btnConfigClear').onclick = async () => {
    if (!(await confirmDialog('清除 OneNET 凭据', '将删除本机保存的 OneNET 配置（回到模拟车模式）。确认？', '清除'))) return
    const r = await api('DELETE', '/api/config', {})
    if (!r.ok) { log('err', '清除配置失败', r.msg || r.code || ''); return }
    $('configView').textContent = JSON.stringify(r.config, null, 2)
    log('ok', 'OneNET 配置已清除', '已回到模拟车模式（除非强制模拟开关之外另有环境变量）')
    await refreshStatus(true)
  }

  $('btnConfigStatus').onclick = async () => {
    const r = await api('GET', '/api/status')
    if (!r.ok) { log('err', '读取配置状态失败', r.msg || ''); return }
    $('configView').textContent = JSON.stringify(r.config, null, 2)
    STATUS = r
    renderStatus()
  }

  $('mockBleToggle').onchange = async () => {
    const want = $('mockBleToggle').checked
    const r = await api('POST', '/api/mock/ble', { connected: want })
    if (r.ok) log('info', '模拟车蓝牙直控', want ? '已开启：车端将忽略云端下行（外部仍回 code 200 / 服务回 ok:false）' : '已关闭：恢复云端可控')
    else { $('mockBleToggle').checked = !want; log('err', '切换模拟蓝牙失败', r.msg || r.code || '') }
  }

  $('btnMockReset').onclick = async () => {
    const r = await api('POST', '/api/mock/reset', {})
    if (r.ok) {
      log('info', '模拟车已重置', '状态/参数/配平恢复默认，蓝牙占用关闭')
      await refreshStatus(true)
      await refreshProperty(true)
    } else log('err', '重置模拟车失败', r.msg || r.code || '')
  }
}

/* ───────────────────────── 初始化 ───────────────────────── */

function bindTabs() {
  for (const tab of $$('.tab')) {
    tab.addEventListener('click', () => {
      $$('.tab').forEach((t) => t.classList.toggle('active', t === tab))
      $$('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + tab.dataset.tab))
    })
  }
}

/* ───────────────────────── SmartPi（智能公元）语音配置包 ───────────────────────── */

function collectSmartPiPayload() {
  const full = collectVoiceConfig()
  return {
    model: $('spModel').value,
    config: {
      parkName: full.parkName,
      wakeWord: full.wakeWord,
      commands: full.commands,
      hardware: { voiceUart: full.hardware.voiceUart },
    },
  }
}

function renderSpPlan(plan, meta) {
  const box = $('spPlanView')
  box.innerHTML = ''
  const head = el('div', 'meta')
  head.append(metaSpan('平台', 'smartpi.cn'), metaSpan('模组（待核对）', plan.model), metaSpan('唤醒词', plan.wakeWord), metaSpan('串口', plan.uart.baud + ' 8N1'))
  box.append(head)
  if (meta && meta.id) {
    const row = el('div', 'row')
    const a = el('a', 'btn btn-primary', '下载配置包 ZIP（' + meta.id + '）')
    a.href = meta.downloadUrl
    row.append(a)
    box.append(row)
  }
  const tbl = el('table', 'tbl')
  const tr = el('tr')
  for (const h of ['id', '命令词', '回复语', '串口 HEX 帧', '机器狗动作（预留）']) tr.append(el('th', '', h))
  tbl.append(tr)
  for (const c of plan.commands) {
    const r = el('tr')
    for (const v of [c.id, c.phrase, c.reply || '—', c.frameHex, c.action.type + (c.action.identifier ? ':' + c.action.identifier : '')]) r.append(el('td', '', v))
    tbl.append(r)
  }
  box.append(tbl)
  box.append(el('p', 'hint', 'ZIP 内含：SMARTPI_SETUP.md、commands.csv、smartpi_plan.json、park_voice_uart.h（主控接收头文件）、FLASH_WIRING_TODO.md（烧录与接线待实测）、manifest.json。不含 WiFi/OneNET 凭据，不含官方语音固件。'))
  if (Array.isArray(plan.limits)) {
    const ul = el('ul', 'warn-list')
    for (const w of plan.limits) ul.append(el('li', '', w))
    box.append(ul)
  }
}

async function refreshSmartPi() {
  const r = await api('GET', '/api/smartpi/artifacts')
  if (!r.ok) { log('err', '读取 SmartPi 配置包失败', r.msg || r.code || ''); return }
  const box = $('spArtifacts')
  box.innerHTML = ''
  if (!r.artifacts || !r.artifacts.length) box.append(el('div', 'empty', '暂无。点上方「导出 SmartPi 配置包」。'))
  for (const a of r.artifacts || []) {
    const row = el('div', 'artifact')
    const info = el('div', 'artifact-info')
    info.append(el('b', '', a.id), el('div', 'hint', `${a.parkName || ''} · ${a.model || ''} · ${a.createdAt || ''} · ${a.files || 0} 个文件 · 仅填写清单`))
    const dl = el('a', 'btn btn-small', '下载 ZIP')
    dl.href = `/api/smartpi/artifacts/${encodeURIComponent(a.id)}/download`
    dl.setAttribute('download', `${a.id}.zip`)
    row.append(info, dl)
    box.append(row)
  }
  const fwBox = $('spFwList')
  fwBox.innerHTML = ''
  if (!r.firmware || !r.firmware.length) fwBox.append(el('div', 'empty', '尚无登记。'))
  for (const f of r.firmware || []) {
    const row = el('div', 'artifact')
    const info = el('div', 'artifact-info')
    info.append(el('b', '', f.name), el('div', 'hint', `${f.size} B · SHA-256 ${f.sha256} · ${f.status || ''} · ${f.registeredAt || ''}`))
    row.append(info)
    fwBox.append(row)
  }
}

function bindSmartPi() {
  $('btnSpPlan').onclick = async () => {
    const p = collectSmartPiPayload()
    const r = await api('POST', '/api/smartpi/plan', p)
    if (!r.ok) { log('err', '生成 SmartPi 填写清单失败', r.msg || r.code || ''); return }
    renderSpPlan(r.plan)
    log('info', 'SmartPi 填写清单已生成', `唤醒词=${r.plan.wakeWord}，命令 ${r.plan.commands.length} 条；请到 smartpi.cn 按清单生成官方固件`)
  }
  $('btnSpExport').onclick = async () => {
    const btn = $('btnSpExport')
    btn.disabled = true
    try {
      const p = collectSmartPiPayload()
      const r = await api('POST', '/api/smartpi/export', p)
      if (!r.ok) { log('err', '导出 SmartPi 配置包失败', r.msg || r.code || ''); return }
      renderSpPlan(r.plan, { id: r.id, downloadUrl: r.downloadUrl })
      log('info', 'SmartPi 配置包已导出', `${r.id}（仅填写清单/主控头文件，不含官方语音固件，未烧录）`)
      await refreshSmartPi()
    } finally { btn.disabled = false }
  }
  $('btnSpRefresh').onclick = () => refreshSmartPi()
  $('btnSpFwRegister').onclick = async () => {
    const p = $('spFwPath').value.trim()
    if (!p) { log('warn', '请先填写固件文件路径', '需先在 smartpi.cn 生成并下载官方固件包到本机'); return }
    const r = await api('POST', '/api/smartpi/firmware/register', { path: p })
    if (!r.ok) { log('err', '固件登记失败', r.msg || r.code || ''); return }
    log('info', '官方固件已登记（未烧录）', `${r.firmware.name} · ${r.firmware.sha256.slice(0, 16)}…${r.duplicate ? '（已存在相同 SHA-256）' : ''}`)
    await refreshSmartPi()
  }
}

async function init() {
  bindTabs()
  bindControlButtons()
  bindHoldButtons()
  bindParams()
  bindVoice()
  bindConfig()
  updateHoldButtons()

  await refreshStatus(true)
  await loadVoiceDefaults()
  bindSmartPi()
  await refreshSmartPi()
  await refreshProperty(true)
  await refreshArtifacts()
  log('info', '网页控制台就绪', forceMock ? '已开启强制模拟车' : STATUS?.defaultMode === 'live' ? '真机模式：请先确认手机 App 已断开蓝牙' : '模拟车模式（未配置 OneNET 凭据）')
}

document.addEventListener('DOMContentLoaded', init)
