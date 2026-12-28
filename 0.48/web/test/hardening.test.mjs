/**
 * @file hardening.test.mjs
 * @brief 独立审查后的回归：BLE 直控 mock 语义、固件登记路径限制、畸形 URI、超大请求体、回环绑定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import { createParkServer } from '../server.mjs'

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function boot(t) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'park-hardening-'))
  const generatedDir = path.join(tmp, 'generated')
  mkdirSync(generatedDir, { recursive: true })
  const app = createParkServer({ rootDir: WEB_DIR, dataDir: path.join(tmp, 'local'), generatedDir, env: {} })
  await new Promise((res) => app.server.listen(0, '127.0.0.1', res))
  const port = app.server.address().port
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await new Promise((res) => app.server.close(res))
    rmSync(tmp, { recursive: true, force: true })
  })
  return { base, port, tmp, app }
}

async function post(base, p, body, headers = {}) {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const ct = r.headers.get('content-type') || ''
  return { status: r.status, body: ct.includes('json') ? await r.json() : null }
}

test('mock BLE 直控：desired 外层 code=0 但 data.ok=false → executed=false，且不改变车速', async (t) => {
  const { base } = await boot(t)
  assert.equal((await post(base, '/api/mock/ble', { connected: true })).status, 200)
  const r = await post(base, '/api/onenet/desired', { params: { speed: 0.4 }, confirm: true })
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.code, 0)
  assert.equal(r.body.data.ok, false)
  assert.equal(r.body.executed, false)
  assert.equal(Number(r.body.readback.values.speed), 0)
  await post(base, '/api/mock/ble', { connected: false })
})

test('固件登记：拒绝非固件扩展名、隐藏文件与本服务私密目录；允许普通 .bin', async (t) => {
  const { base, tmp } = await boot(t)
  const hosts = await post(base, '/api/smartpi/firmware/register', { path: '/etc/hosts' })
  assert.equal(hosts.status, 400)
  assert.equal(hosts.body.code, 'BAD_PATH')

  const hidden = path.join(tmp, '.hidden.bin')
  writeFileSync(hidden, 'x')
  const h = await post(base, '/api/smartpi/firmware/register', { path: hidden })
  assert.equal(h.status, 400)
  assert.equal(h.body.code, 'BAD_PATH')

  const secret = path.join(tmp, 'local', 'onenet.json')
  mkdirSync(path.dirname(secret), { recursive: true })
  writeFileSync(secret, '{"key":"fake"}.bin')
  const s = await post(base, '/api/smartpi/firmware/register', { path: secret })
  assert.equal(s.status, 400)
  assert.equal(s.body.code, 'BAD_PATH')

  const good = path.join(tmp, 'smartpi_official.bin')
  writeFileSync(good, Buffer.from('fake-firmware'))
  const g = await post(base, '/api/smartpi/firmware/register', { path: good })
  assert.equal(g.status, 200)
  assert.equal(g.body.firmware.status, 'registered-not-flashed')
  assert.equal(g.body.firmware.name, 'smartpi_official.bin')
  assert.equal(g.body.firmware.size, 13)
  assert.match(g.body.firmware.sha256, /^[0-9a-f]{64}$/)
})

test('畸形百分号编码返回 400 BAD_ID，不是 500', async (t) => {
  const { base } = await boot(t)
  const r = await fetch(base + '/api/smartpi/artifacts/%E0%A4%A/download')
  assert.equal(r.status, 400)
  assert.equal((await r.json()).code, 'BAD_ID')
})

test('超过 256KB 的请求体收到 413 TOO_LARGE', async (t) => {
  const { base } = await boot(t)
  const r = await fetch(base + '/api/smartpi/plan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pad: 'x'.repeat(300 * 1024) }),
  })
  assert.equal(r.status, 413)
  assert.equal((await r.json()).code, 'TOO_LARGE')
})

test('Host 白名单：伪造 Host 被 403 拒绝；非回环 HOST 启动被拒绝', async (t) => {
  const { port } = await boot(t)
  const raw = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/status', headers: { Host: 'evil.example' } }, (res) => {
      let d = ''
      res.on('data', (c) => (d += c))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(raw.status, 403)
  assert.equal(raw.body.code, 'BAD_HOST')

  const p = spawnSync(process.execPath, [path.join(WEB_DIR, 'server.mjs')], {
    env: { ...process.env, HOST: '0.0.0.0', PORT: '0' }, encoding: 'utf8', timeout: 5000,
  })
  assert.equal(p.status, 1)
  assert.match(p.stderr, /拒绝启动/)
})

test('首页 SmartPi 面板文案与实际导出的文件清单一致', async (t) => {
  const { base } = await boot(t)
  const html = await (await fetch(base + '/')).text()
  const js = await (await fetch(base + '/app.js')).text()
  assert.ok(js.includes('FLASH_WIRING_TODO.md'))
  assert.ok(!js.includes('烧录与接线_待实测.md'))
  assert.ok(js.includes('CANCELLED_BY_ESTOP') && js.includes('desiredEpoch'))
  assert.ok(html.includes('smartpiCard'))
})
