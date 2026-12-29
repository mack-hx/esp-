/**
 * @file server.test.mjs
 * @brief 0.49 网页服务（mock 车 / 真机适配层 / 语音生成下载 / 烧录守卫 / 配置脱敏）自动化测试。
 *
 * 运行：cd 0.49/web && node --test test/server.test.mjs
 * 全部使用临时目录与伪造凭据；不访问外网、不烧录真实设备。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { createParkServer } from '../server.mjs'
import { FlashManager } from '../lib/flash.mjs'
import { OneNetError } from '../lib/onenet.mjs'
import { defaultConfig } from '../voice/index.mjs'

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function boot(t = null, opts = {}) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'park-web-test-'))
  const generatedDir = path.join(tmp, 'generated')
  mkdirSync(generatedDir, { recursive: true })
  const flash =
    opts.flash ||
    new FlashManager({ generatedDir, logDir: path.join(tmp, 'logs'), portExists: () => false, portBusy: () => false })
  const app = createParkServer({
    rootDir: WEB_DIR,
    dataDir: path.join(tmp, 'local'),
    generatedDir,
    store: opts.store,
    flash,
    env: opts.env || {},
  })
  await new Promise((res) => app.server.listen(0, '127.0.0.1', res))
  const base = `http://127.0.0.1:${app.server.address().port}`
  const close = async () => {
    await new Promise((res) => app.server.close(res))
    rmSync(tmp, { recursive: true, force: true })
  }
  if (t && typeof t.after === 'function') t.after(close)
  return { app, base, tmp, generatedDir, close }
}

async function call(base, method, p, body, opts = {}) {
  const init = { method, headers: { ...(opts.headers || {}) } }
  if (body !== undefined) {
    init.headers['Content-Type'] = opts.contentType || 'application/json'
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  const r = await fetch(base + p, init)
  const ct = r.headers.get('content-type') || ''
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer())
  return { status: r.status, headers: r.headers, body: data }
}

function rawRequest(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ───────────────────── 静态页面、路由、Host 与 Content-Type 守卫 ───────────────────── */

test('静态页面与基础守卫', async (t) => {
  const { base, app } = await boot(t)

  const home = await call(base, 'GET', '/')
  assert.equal(home.status, 200)
  assert.match(home.headers.get('content-type'), /text\/html/)
  assert.match(home.body.toString('utf8'), /平衡机器狗/)
  assert.match(home.body.toString('utf8'), /按住移动/)

  const js = await call(base, 'GET', '/app.js')
  assert.equal(js.status, 200)
  assert.match(js.headers.get('content-type'), /javascript/)
  const css = await call(base, 'GET', '/style.css')
  assert.equal(css.status, 200)

  const nf = await call(base, 'GET', '/api/nope')
  assert.equal(nf.status, 404)
  assert.equal(nf.body.code, 'NOT_FOUND')

  // 非本机 Host 拒绝（防 DNS rebinding）
  const port = app.server.address().port
  const evil = await rawRequest(port, { path: '/api/status', headers: { Host: 'evil.example' } })
  assert.equal(evil.status, 403)
  const ok = await rawRequest(port, { path: '/api/status', headers: { Host: `127.0.0.1:${port}` } })
  assert.equal(ok.status, 200)

  // 写请求必须 application/json（防跨站简单表单 POST）
  const badCt = await call(base, 'POST', '/api/onenet/desired', JSON.stringify({ params: { speed: 0.2 }, confirm: true }), {
    contentType: 'text/plain',
  })
  assert.equal(badCt.status, 415)
  assert.equal(badCt.body.code, 'BAD_CONTENT_TYPE')

  // 非法 JSON
  const badJson = await call(base, 'POST', '/api/onenet/desired', '{nope', { contentType: 'application/json' })
  assert.equal(badJson.status, 400)
})

/* ───────────────────── 默认 mock 状态与只读 ───────────────────── */

test('未配置凭据时默认 mock 模式；属性回读、目标列表', async (t) => {
  const { base } = await boot(t)

  const st = await call(base, 'GET', '/api/status')
  assert.equal(st.status, 200)
  assert.equal(st.body.ok, true)
  assert.equal(st.body.defaultMode, 'mock')
  assert.equal(st.body.configured, false)
  assert.equal(st.body.config.configured, false)
  // 脱敏状态绝无密钥字段
  const stText = JSON.stringify(st.body.config)
  assert.ok(!/accessKey|AccessKey|productAccessKey|deviceAccessKey/i.test(stText))
  assert.equal(st.body.targets.length, 2)
  assert.deepEqual(st.body.targets.map((x) => x.id).sort(), ['esp32s3-park', 'su03t'])
  assert.equal(typeof st.body.mock.ble, 'boolean')

  const prop = await call(base, 'GET', '/api/onenet/property')
  assert.equal(prop.status, 200)
  assert.equal(prop.body.ok, true)
  assert.equal(prop.body.mode, 'mock')
  assert.equal(prop.body.values.state, 'BALANCING')
  assert.equal(Number(prop.body.values.speed), 0)
  assert.ok('pitch' in prop.body.values)
  assert.ok('servo1_angle' in prop.body.values)

  const defs = await call(base, 'GET', '/api/voice/defaults')
  assert.equal(defs.body.ok, true)
  assert.equal(defs.body.config.target, 'esp32s3-park')
  assert.ok(Array.isArray(defs.body.config.prompts) && defs.body.config.prompts.length > 0)
  assert.ok(Array.isArray(defs.body.config.commands) && defs.body.config.commands.length > 0)
})

/* ───────────────────── 运动控制：确认、档位、回读、守门 ───────────────────── */

test('期望值写入：二次确认、档位白名单、回读', async (t) => {
  const { base } = await boot(t)

  // 未确认
  const noConfirm = await call(base, 'POST', '/api/onenet/desired', { params: { speed: 0.2 } })
  assert.equal(noConfirm.status, 428)
  assert.equal(noConfirm.body.code, 'NEED_CONFIRM')

  // 非离散档位
  for (const bad of [0.3, 1, 2, -0.1, 100]) {
    const r = await call(base, 'POST', '/api/onenet/desired', { params: { speed: bad }, confirm: true })
    assert.equal(r.status, 400, `speed=${bad} 应被拒绝`)
    assert.equal(r.body.code, 'BAD_PARAMS')
  }

  // 不允许的属性
  const badProp = await call(base, 'POST', '/api/onenet/desired', { params: { bal_kp: 99 }, confirm: true })
  assert.equal(badProp.status, 400)
  const badLed = await call(base, 'POST', '/api/onenet/desired', { params: { led_on: 5 }, confirm: true })
  assert.equal(badLed.status, 400)
  const empty = await call(base, 'POST', '/api/onenet/desired', { params: {}, confirm: true })
  assert.equal(empty.status, 400)

  // 合法前进 0.4，带写后回读
  const fwd = await call(base, 'POST', '/api/onenet/desired', { params: { speed: 0.4 }, confirm: true })
  assert.equal(fwd.status, 200)
  assert.equal(fwd.body.ok, true)
  assert.equal(fwd.body.executed, true)
  assert.equal(fwd.body.mode, 'mock')
  assert.equal(fwd.body.readback.ok, true)
  assert.equal(Number(fwd.body.readback.values.speed), 0.4)

  const prop = await call(base, 'GET', '/api/onenet/property')
  assert.equal(Number(prop.body.values.speed), 0.4)

  // 松手补 0
  const stop = await call(base, 'POST', '/api/onenet/desired', { params: { speed: 0 }, confirm: true })
  assert.equal(stop.body.ok, true)
  assert.equal(Number(stop.body.readback.values.speed), 0)

  // 原地转档位与 LED
  const turn = await call(base, 'POST', '/api/onenet/desired', { params: { speed: 1.8, led_on: 1, led_color: 255 }, confirm: true })
  assert.equal(turn.body.ok, true)
  assert.equal(Number(turn.body.readback.values.speed), 1.8)
  assert.equal(Number(turn.body.readback.values.led_on), 1)
  assert.equal(Number(turn.body.readback.values.led_color), 255)
})

test('服务调用：确认、蓝牙占用（data.ok=false）、参数双层字符串解析', async (t) => {
  const { base } = await boot(t)

  // 未知服务 / 缺少确认
  assert.equal((await call(base, 'POST', '/api/onenet/service', { identifier: 'rm -rf' })).status, 400)
  const nc = await call(base, 'POST', '/api/onenet/service', { identifier: 'stop' })
  assert.equal(nc.status, 428)
  assert.equal(nc.body.code, 'NEED_CONFIRM')
  for (const id of ['stand', 'calibrate', 'param_save', 'param_set', 'trim_record', 'trim_save', 'trim_clear']) {
    const r = await call(base, 'POST', '/api/onenet/service', { identifier: id })
    assert.equal(r.status, 428, `${id} 必须二次确认`)
  }

  // 只读服务不需要 confirm；param_get/trim_get 双 JSON 编码
  const pg = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_get' })
  assert.equal(pg.status, 200)
  assert.equal(pg.body.ok, true)
  assert.equal(pg.body.executed, true)
  assert.equal(pg.body.encodedLayers, 2)
  assert.equal(typeof pg.body.values, 'object')
  assert.equal(pg.body.values.bal_kp, 40)

  const tg = await call(base, 'POST', '/api/onenet/service', { identifier: 'trim_get' })
  assert.equal(tg.body.ok, true)
  assert.ok(Array.isArray(tg.body.values.pts))
  assert.equal(tg.body.values.ref, 100)

  // 急停：确认后执行并带回读（mock 转 IDLE）
  const es = await call(base, 'POST', '/api/onenet/service', { identifier: 'stop', confirm: true })
  assert.equal(es.body.ok, true)
  assert.equal(es.body.executed, true)
  assert.equal(es.body.readback.ok, true)
  assert.equal(es.body.readback.values.state, 'IDLE')
  assert.equal(Number(es.body.readback.values.speed), 0)

  // 起立恢复
  const stand = await call(base, 'POST', '/api/onenet/service', { identifier: 'stand', confirm: true })
  assert.equal(stand.body.ok, true)
  assert.equal(stand.body.executed, true)
  assert.equal(stand.body.readback.values.state, 'BALANCING')

  // 模拟手机蓝牙直控：服务应答 data.ok=false → executed=false；属性写入回读不生效
  await call(base, 'POST', '/api/mock/ble', { connected: true })
  const stopBle = await call(base, 'POST', '/api/onenet/service', { identifier: 'stop', confirm: true })
  assert.equal(stopBle.status, 200)
  assert.equal(stopBle.body.ok, true)
  assert.equal(stopBle.body.data.ok, false)
  assert.equal(stopBle.body.executed, false)
  const pgBle = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_get' })
  assert.equal(pgBle.body.executed, false)
  assert.equal(pgBle.body.valuesPresent, false)

  const desBle = await call(base, 'POST', '/api/onenet/desired', { params: { speed: 0.6 }, confirm: true })
  assert.equal(desBle.body.ok, true)
  assert.equal(desBle.body.readback.ok, true)
  assert.notEqual(Number(desBle.body.readback.values.speed), 0.6, '蓝牙直控时回读应保持未生效')

  await call(base, 'POST', '/api/mock/ble', { connected: false })
  const desOk = await call(base, 'POST', '/api/onenet/desired', { params: { speed: 0.6 }, confirm: true })
  assert.equal(Number(desOk.body.readback.values.speed), 0.6)
})

test('参数写入/保存、配平记录/保存/清除', async (t) => {
  const { base } = await boot(t)

  // param_set 需要 payload 对象
  const noPayload = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_set', confirm: true })
  assert.equal(noPayload.status, 400)
  const badVal = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_set', confirm: true, payload: { bal_kp: 'x' } })
  assert.equal(badVal.status, 400)
  const badKey = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_set', confirm: true, payload: { '__proto__': 1 } })
  assert.equal(badKey.status, 400)

  const set = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_set', confirm: true, payload: { bal_kp: 41, bal_kd: 1.5 } })
  assert.equal(set.status, 200)
  assert.equal(set.body.ok, true)
  assert.equal(set.body.executed, true)
  assert.equal(set.body.readback.ok, true)

  const pg = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_get' })
  assert.equal(pg.body.values.bal_kp, 41)
  assert.equal(pg.body.values.bal_kd, 1.5)

  const save = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_save', confirm: true })
  assert.equal(save.body.ok, true)
  assert.equal(save.body.executed, true)
  assert.equal(save.body.data.ok, true)

  // 配平：记录一个点 → n+1；清除 → 0
  const t0 = await call(base, 'POST', '/api/onenet/service', { identifier: 'trim_get' })
  const n0 = t0.body.values.pts.length
  const rec = await call(base, 'POST', '/api/onenet/service', { identifier: 'trim_record', confirm: true })
  assert.equal(rec.body.ok, true)
  assert.equal(rec.body.executed, true)
  const t1 = await call(base, 'POST', '/api/onenet/service', { identifier: 'trim_get' })
  assert.equal(t1.body.values.pts.length, n0 + 1)
  assert.equal((await call(base, 'POST', '/api/onenet/service', { identifier: 'trim_save', confirm: true })).body.executed, true)
  const clr = await call(base, 'POST', '/api/onenet/service', { identifier: 'trim_clear', confirm: true })
  assert.equal(clr.body.executed, true)
  const t2 = await call(base, 'POST', '/api/onenet/service', { identifier: 'trim_get' })
  assert.equal(t2.body.values.pts.length, 0)
})

/* ───────────────────── 配置保存脱敏与清除 ───────────────────── */

test('OneNET 配置保存/脱敏/清除', async (t) => {
  const { base } = await boot(t)
  const FAKE_KEY = 'c2VjcmV0LWZha2Uta2V5LTAx'
  const save = await call(base, 'POST', '/api/config', {
    productId: 'pid-test', deviceName: 'dev-test', productAccessKey: FAKE_KEY, apiBase: 'https://iot-api.heclouds.com',
  })
  assert.equal(save.status, 200)
  assert.equal(save.body.ok, true)
  assert.equal(save.body.config.configured, true)
  assert.equal(save.body.config.keySource, 'product')
  assert.equal(save.body.config.source, 'file')
  const text = JSON.stringify(save.body)
  assert.ok(!text.includes(FAKE_KEY), '响应不得回显 AccessKey')
  assert.ok(!text.includes('secret-fake-key'))
  assert.ok(!('productAccessKey' in save.body.config))

  const st = await call(base, 'GET', '/api/status')
  assert.ok(!JSON.stringify(st.body.config).includes(FAKE_KEY))
  assert.equal(st.body.defaultMode, 'live')

  // 非法 apiBase → 400 而不是 500
  const bad = await call(base, 'POST', '/api/config', { apiBase: 'ftp://x' })
  assert.equal(bad.status, 400)

  // 留空（未给字段）保持原值
  const keep = await call(base, 'POST', '/api/config', { deviceName: 'dev-2' })
  assert.equal(keep.body.config.deviceName, 'dev-2')
  assert.equal(keep.body.config.hasProductKey, true)

  const cleared = await call(base, 'DELETE', '/api/config', {})
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.config.configured, false)
  const st2 = await call(base, 'GET', '/api/status')
  assert.equal(st2.body.defaultMode, 'mock')
})

/* ───────────────────── 语音配置：校验、生成、下载、历史 ───────────────────── */

test('语音模块：校验 → 生成 → 下载 ZIP → 历史生成物', async (t) => {
  const { base } = await boot(t)

  const cfg = defaultConfig()
  cfg.parkName = '自动化测试公园'
  const gen = await call(base, 'POST', '/api/voice/generate', { config: cfg })
  assert.equal(gen.status, 201, JSON.stringify(gen.body).slice(0, 300))
  assert.equal(gen.body.ok, true)
  const wrap = gen.body.manifest
  const m = wrap.manifest
  assert.equal(wrap.id, m.id)
  assert.equal(wrap.flashable, m.flashable)
  assert.match(m.id, /^park-\d{8}-\d{6}-[A-Za-z0-9]{4}$/)
  assert.equal(m.target, 'esp32s3-park')
  assert.equal(m.parkName, '自动化测试公园')
  assert.equal(m.flashable, true)
  assert.ok(Array.isArray(m.files) && m.files.length >= 3)
  assert.ok(m.files.some((f) => /firmware\/platformio\.ini$/.test(f.path)))
  assert.ok(m.files.some((f) => /park_config\.h$/.test(f.path)))
  assert.ok(m.files.some((f) => /prompts\.md$/.test(f.path)))
  // 未填写 AccessKey，生成内容不应凭空出现密钥
  assert.equal(gen.body.downloadUrl, `/api/voice/artifacts/${m.id}/download`)

  // 校验接口
  const v = await call(base, 'POST', '/api/voice/validate', { config: cfg })
  assert.equal(v.body.ok, true)

  // 非法配置：目标不存在、速度非法 → 422 带 errors
  const badcfg = JSON.parse(JSON.stringify(cfg))
  badcfg.commands[0].action = { type: 'onenet_desired', property: 'speed', value: 0.3 }
  const bad = await call(base, 'POST', '/api/voice/generate', { config: badcfg })
  assert.equal(bad.status, 422)
  assert.equal(bad.body.ok, false)
  assert.ok(bad.body.errors.length > 0)

  // 历史列表与详情
  const list = await call(base, 'GET', '/api/voice/artifacts')
  assert.equal(list.body.ok, true)
  assert.ok(list.body.artifacts.some((a) => a.id === m.id))
  const detail = await call(base, 'GET', `/api/voice/artifacts/${m.id}`)
  assert.equal(detail.body.manifest.id, m.id)

  // 下载 ZIP
  const dl = await call(base, 'GET', `/api/voice/artifacts/${m.id}/download`)
  assert.equal(dl.status, 200)
  assert.match(dl.headers.get('content-type'), /application\/zip/)
  assert.match(dl.headers.get('content-disposition'), new RegExp(`${m.id}\\.zip`))
  assert.equal(dl.body.subarray(0, 2).toString(), 'PK')
  assert.ok(dl.body.length > 500)

  // 路径与格式守卫
  assert.equal((await call(base, 'GET', '/api/voice/artifacts/..%2F..%2Fetc')).status, 400)
  assert.equal((await call(base, 'GET', '/api/voice/artifacts/park-20260101-000000-ABCD')).status, 404)

  // su03t 仅配置包，flashable=false
  const cfg2 = defaultConfig()
  cfg2.target = 'su03t'
  const gen2 = await call(base, 'POST', '/api/voice/generate', { config: cfg2 })
  assert.equal(gen2.status, 201, JSON.stringify(gen2.body).slice(0, 300))
  assert.equal(gen2.body.manifest.flashable, false)
  assert.equal(gen2.body.manifest.target, 'su03t')
})

/* ───────────────────── 烧录守卫（真实 FlashManager + 假 runner） ───────────────────── */

test('烧录：确认、串口白名单、未连接、不可烧录目标、成功任务轮询', async (t) => {
  const { base, app, generatedDir } = await boot(t)
  const cfg = defaultConfig()
  const gen = await call(base, 'POST', '/api/voice/generate', { config: cfg })
  assert.equal(gen.status, 201)
  const id = gen.body.manifest.id
  const manifestPath = path.join(generatedDir, id, 'manifest.json')
  const disk = JSON.parse(readFileSync(manifestPath, 'utf8'))

  // 守卫：flashable=true 但 status=config-only 也应拒绝（自造样本，不依赖模板当前验证状态）
  const guardDir = path.join(generatedDir, 'park-20260101-000000-GRD1')
  mkdirSync(path.join(guardDir, 'firmware'), { recursive: true })
  writeFileSync(path.join(guardDir, 'firmware', 'platformio.ini'), '[env:esp32-s3-devkitc-1]\n')
  writeFileSync(
    path.join(guardDir, 'manifest.json'),
    JSON.stringify({ ...disk, id: 'park-20260101-000000-GRD1', flashable: true, status: 'config-only' }),
  )

  const OK_PORT = '/dev/cu.usbmodem1101'
  const runnerCalls = []
  let releaseRunner
  const gate = new Promise((res) => { releaseRunner = res })
  app.flash.portExists = (p) => p === OK_PORT
  app.flash.portBusy = () => false
  app.flash.runner = async (projectDir, port, onLine) => {
    runnerCalls.push({ projectDir, port })
    onLine('Compiling .pio/build/esp32-s3-devkitc-1/src/main.cpp.o')
    await gate
    onLine('Uploading .pio/build/esp32-s3-devkitc-1/firmware.bin')
    onLine('SUCCESS')
    return { exitCode: 0 }
  }

  // config-only（即使 flashable=true）→ 422 NOT_FLASHABLE
  const guard = await call(base, 'POST', '/api/flash/start', { id: 'park-20260101-000000-GRD1', port: OK_PORT, confirm: true })
  assert.equal(guard.status, 422)
  assert.equal(guard.body.code, 'NOT_FLASHABLE')

  // 若目标模板尚未经 PlatformIO 编译验证（config-only），真实生成物同样被拒；测试则把磁盘样本提升为已编译态再测后续守卫
  if (disk.status === 'config-only') {
    const raw = await call(base, 'POST', '/api/flash/start', { id, port: OK_PORT, confirm: true })
    assert.equal(raw.status, 422)
    assert.equal(raw.body.code, 'NOT_FLASHABLE')
    const promoted = { ...disk, status: 'compile-verified', flashable: true }
    writeFileSync(manifestPath, JSON.stringify(promoted, null, 2))
  }

  // 未带确认
  const nc = await call(base, 'POST', '/api/flash/start', { id, port: OK_PORT })
  assert.equal(nc.status, 428)
  assert.equal(nc.body.code, 'NEED_CONFIRM')

  // 不存在的生成物
  const noArt = await call(base, 'POST', '/api/flash/start', { id: 'park-20260101-000000-ABCD', port: OK_PORT, confirm: true })
  assert.equal(noArt.status, 404)

  // 路径穿越 ID
  const trav = await call(base, 'POST', '/api/flash/start', { id: '../../x', port: OK_PORT, confirm: true })
  assert.equal(trav.status, 400)

  // 非法串口名（防命令注入 / 任意设备）
  for (const p of ['/dev/cu.usbmodem1;rm -rf /', '/dev/null', '/dev/cu.Bluetooth-Incoming-Port', 'cu.usbmodem1']) {
    const r = await call(base, 'POST', '/api/flash/start', { id, port: p, confirm: true })
    assert.equal(r.status, 400, `串口 ${p} 应被拒绝`)
    assert.equal(r.body.code, 'BAD_PORT')
  }

  // 未连接设备
  const nodev = await call(base, 'POST', '/api/flash/start', { id, port: '/dev/cu.usbmodem9999', confirm: true })
  assert.equal(nodev.status, 409)
  assert.equal(nodev.body.code, 'NO_DEVICE')
  assert.equal(runnerCalls.length, 0)

  // su03t 配置包不可烧录
  const c2 = defaultConfig()
  c2.target = 'su03t'
  const g2 = await call(base, 'POST', '/api/voice/generate', { config: c2 })
  const nf = await call(base, 'POST', '/api/flash/start', { id: g2.body.manifest.id, port: OK_PORT, confirm: true })
  assert.equal(nf.status, 422)
  assert.equal(nf.body.code, 'NOT_FLASHABLE')

  // 成功任务：启动 → 轮询到 success
  const start = await call(base, 'POST', '/api/flash/start', { id, port: OK_PORT, confirm: true })
  assert.equal(start.status, 202, JSON.stringify(start.body))
  assert.equal(start.body.ok, true)
  assert.equal(start.body.port, OK_PORT)
  assert.ok(start.body.jobId)

  // 并发任务被拒
  const busy = await call(base, 'POST', '/api/flash/start', { id, port: OK_PORT, confirm: true })
  assert.equal(busy.status, 409)
  assert.equal(busy.body.code, 'BUSY')

  // 运行中也能查询到 running 状态
  const mid = await call(base, 'GET', `/api/flash/job/${start.body.jobId}`)
  assert.equal(mid.body.job.state, 'running')
  releaseRunner()

  let job = null
  for (let i = 0; i < 100; i++) {
    const r = await call(base, 'GET', `/api/flash/job/${start.body.jobId}`)
    assert.equal(r.status, 200)
    job = r.body.job
    if (job.state !== 'running') break
    await sleep(20)
  }
  assert.equal(job.state, 'success')
  assert.equal(job.exitCode, 0)
  assert.ok(job.lines.some((l) => l.includes('SUCCESS')))
  assert.equal(job.artifact, id)
  assert.equal(runnerCalls.length, 1)
  assert.equal(runnerCalls[0].port, OK_PORT)
  assert.ok(runnerCalls[0].projectDir.endsWith(path.join(id, 'firmware')))
  assert.ok(runnerCalls[0].projectDir.startsWith(generatedDir))
  assert.equal(app.flash.hasRunningJob(), false)

  // 不存在的任务
  assert.equal((await call(base, 'GET', '/api/flash/job/flash-nope')).status, 404)
})

/* ───────────────────── 真机适配层（假 client 注入） ───────────────────── */

test('live 模式适配：调用语义、双层 values、错误映射、data.ok=false、?mode=mock 强制模拟', async (t) => {
  const calls = []
  const client = {
    queryProperty: async () => {
      calls.push(['queryProperty'])
      return {
        ok: true, code: 0, msg: '', retriedWithServerClock: false,
        data: { list: [{ identifier: 'speed', value: '0.2', time: 1 }, { identifier: 'state', value: 'BALANCING', time: 1 }] },
      }
    },
    setDesired: async (params) => {
      calls.push(['setDesired', params])
      return { ok: true, code: 0, msg: '', data: {}, accepted: true, executed: true }
    },
    callService: async (identifier, params) => {
      calls.push(['callService', identifier, params])
      if (identifier === 'param_get') return { ok: true, code: 0, msg: '', data: { values: JSON.stringify(JSON.stringify({ bal_kp: 40 })) } }
      if (identifier === 'trim_get') return { ok: true, code: 0, msg: '', data: { values: JSON.stringify(JSON.stringify({ n: 1, ref: 100, pz: 0, pts: [[100, 0]] })) } }
      if (identifier === 'stop') return { ok: true, code: 0, msg: '', data: { ok: false } }
      if (identifier === 'param_set') return { ok: true, code: 0, msg: '', data: {} }
      return { ok: true, code: 0, msg: '', data: { ok: true } }
    },
  }
  const status = {
    configured: true, productId: 'pid-live', deviceName: 'dev-live', keySource: 'product', hasProductKey: true,
    hasDeviceKey: false, apiBase: 'https://iot-api.heclouds.com', source: 'file', updatedAt: null,
  }
  const store = { status: () => status, client: () => client, save: () => status, clear: () => status }
  const { base } = await boot(t, { store })

  const st = await call(base, 'GET', '/api/status')
  assert.equal(st.body.defaultMode, 'live')
  assert.equal(st.body.configured, true)

  const prop = await call(base, 'GET', '/api/onenet/property')
  assert.equal(prop.body.ok, true)
  assert.equal(prop.body.mode, 'live')
  assert.equal(prop.body.values.state, 'BALANCING')
  assert.equal(Number(prop.body.values.speed), 0.2)

  const des = await call(base, 'POST', '/api/onenet/desired', { params: { speed: 0.2 }, confirm: true })
  assert.equal(des.body.ok, true)
  assert.equal(des.body.mode, 'live')
  assert.equal(des.body.executed, true)
  assert.equal(des.body.readback.ok, true)
  assert.deepEqual(calls.find((c) => c[0] === 'setDesired')[1], { speed: 0.2 })

  // param_set 服务端必须包成 { values: JSON.stringify(payload) }
  const ps = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_set', confirm: true, payload: { bal_kp: 41 } })
  assert.equal(ps.body.ok, true)
  assert.equal(ps.body.executed, true)
  const psCall = calls.filter((c) => c[0] === 'callService' && c[1] === 'param_set').pop()
  assert.deepEqual(psCall[2], { values: '{"bal_kp":41}' })

  // 只读 param_get：未要求 confirm，字符串套 JSON 被逐层解析
  const pg = await call(base, 'POST', '/api/onenet/service', { identifier: 'param_get' })
  assert.equal(pg.body.ok, true)
  assert.equal(pg.body.encodedLayers, 2)
  assert.equal(pg.body.values.bal_kp, 40)

  // stop 服务：外层 ok=true，但 data.ok=false → executed=false（蓝牙直控/拒绝执行）
  const stop = await call(base, 'POST', '/api/onenet/service', { identifier: 'stop', confirm: true })
  assert.equal(stop.body.ok, true)
  assert.equal(stop.body.data.ok, false)
  assert.equal(stop.body.executed, false)

  // ?mode=mock 强制走模拟车，不触碰 client
  const before = calls.length
  const mockDes = await call(base, 'POST', '/api/onenet/desired?mode=mock', { params: { speed: 0.4 }, confirm: true })
  assert.equal(mockDes.body.mode, 'mock')
  assert.equal(mockDes.body.readback.ok, true)
  assert.equal(Number(mockDes.body.readback.values.speed), 0.4)
  assert.equal(calls.length, before, '强制模拟不应调用真实 client')

  // 上游 OneNET 错误（OneNetError）映射为 200 + ok:false + code/msg，不 500
  client.queryProperty = async () => {
    throw new OneNetError('OneNET 10403', { code: 10403, msg: '鉴权失败', httpStatus: 403 })
  }
  const err = await call(base, 'GET', '/api/onenet/property')
  assert.equal(err.status, 200)
  assert.equal(err.body.ok, false)
  assert.equal(err.body.code, 10403)
  assert.match(err.body.msg, /鉴权失败/)
  assert.equal(err.body.values, null)

  // 错误写入路径：setDesired 抛错 → 200 ok:false，不执行
  client.setDesired = async () => {
    throw new OneNetError('OneNET 2306', { code: 2306, msg: '设备不在线', httpStatus: 200 })
  }
  const derr = await call(base, 'POST', '/api/onenet/desired', { params: { speed: 0.2 }, confirm: true })
  assert.equal(derr.status, 200)
  assert.equal(derr.body.ok, false)
  assert.equal(derr.body.code, 2306)
})

/* ───────────────────── 生成物目录初始为空 ───────────────────── */

test('历史生成物为空时返回空数组', async (t) => {
  const { base, generatedDir } = await boot(t)
  assert.deepEqual(readdirSync(generatedDir), [])
  const r = await call(base, 'GET', '/api/voice/artifacts')
  assert.equal(r.body.ok, true)
  assert.deepEqual(r.body.artifacts, [])
})
