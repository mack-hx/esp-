import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import * as sp from '../voice/smartpi.mjs'
import { defaultConfig } from '../voice/schema.mjs'

const FIXED = new Date('2026-12-26T13:00:00Z')
function cfg(patch = {}) { return { ...defaultConfig(), parkName: '测试公园', wakeWord: '你好测试', ...patch } }

test('frameFor：AA 55 id cs 55 AA，校验与边界', () => {
  assert.deepEqual(sp.frameFor(1).bytes, [0xAA, 0x55, 0x01, 0x5B, 0x55, 0xAA])
  assert.equal(sp.frameFor(1).hex, 'AA 55 01 5B 55 AA')
  assert.equal(sp.frameFor(2).hex, 'AA 55 02 58 55 AA')
  for (let id = 1; id <= 254; id++) {
    const b = sp.frameFor(id).bytes
    assert.equal(b.length, 6); assert.equal(b[0], 0xAA); assert.equal(b[5], 0xAA)
    assert.equal(b[2], id); assert.equal(b[3], (0xaa ^ 0x55 ^ id ^ 0x55 ^ 0xaa ^ 0x5a) & 0xff)
  }
  assert.throws(() => sp.frameFor(0)); assert.throws(() => sp.frameFor(255)); assert.throws(() => sp.frameFor(1.5)); assert.throws(() => sp.frameFor('1'))
})

test('buildSmartPiPlan：默认配置产出命令帧，且不含 OneNET/WiFi 凭据', () => {
  const c = cfg({ productAccessKey: 'SECRET_AK_XYZ', wifi: { ssid: 'home', password: 'wifi-pass-123' }, productId: 'PID1', deviceName: 'DEV1' })
  const plan = sp.buildSmartPiPlan(c, { now: FIXED })
  assert.equal(plan.generatedAt, FIXED.toISOString())
  assert.equal(plan.model, 'CI-03T')
  assert.equal(plan.uart.baud, 9600)
  assert.equal(plan.commands.length, c.commands.length)
  assert.equal(plan.commands[0].frameHex, 'AA 55 01 5B 55 AA')
  const txt = JSON.stringify(plan)
  for (const secret of ['SECRET_AK_XYZ', 'wifi-pass-123', 'PID1', 'DEV1']) assert.ok(!txt.includes(secret), `泄漏 ${secret}`)
  assert.equal(plan.mcuSideAssumption.rxPin, 18)
})

test('buildSmartPiPlan：自定义模组/波特率/跳过空回复', () => {
  const p = sp.buildSmartPiPlan({ parkName: 'A', wakeWord: '小园小园', model: 'CI-03T', baud: 115200, commands: [{ id: 7, phrase: '开灯', replyText: '' }] }, { now: FIXED })
  assert.equal(p.model, 'CI-03T'); assert.equal(p.uart.baud, 115200); assert.equal(p.commands[0].reply, ''); assert.equal(p.commands[0].action.type, 'none')
})

test('buildSmartPiPlan：非法输入拒绝', () => {
  assert.throws(() => sp.buildSmartPiPlan(null))
  assert.throws(() => sp.buildSmartPiPlan(cfg({ commands: [] })))
  assert.throws(() => sp.buildSmartPiPlan(cfg({ wakeWord: '' })))
  assert.throws(() => sp.buildSmartPiPlan(cfg({ commands: [{ id: 0, phrase: 'a' }] })))
  assert.throws(() => sp.buildSmartPiPlan(cfg({ commands: [{ id: 1, phrase: 'a' }, { id: 1, phrase: 'b' }] })))
  assert.throws(() => sp.buildSmartPiPlan(cfg({ commands: [{ id: 1, phrase: '同一句' }, { id: 2, phrase: '同一句' }] })))
  assert.throws(() => sp.buildSmartPiPlan(cfg({ baud: 100 })))
  assert.throws(() => sp.buildSmartPiPlan(cfg({ model: 'x'.repeat(30) })))
})

test('renderHostHeader：C 枚举与解析函数存在', () => {
  const h = sp.renderHostHeader(sp.buildSmartPiPlan(cfg(), { now: FIXED }))
  assert.match(h, /#define PARK_VOICE_UART_BAUD 9600u/)
  assert.match(h, /park_voice_parse/)
  assert.match(h, /PARK_VOICE_ACTION_2_ONENET_SERVICE_STOP = 2/)
  assert.ok(!h.includes('SECRET'))
})

test('exportSmartPiBundle：文件集/哈希/目录不覆盖/列表', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sp-test-'))
  try {
    const r = sp.exportSmartPiBundle(cfg(), { outDir: tmp, now: FIXED })
    assert.match(r.id, sp.SMARTPI_ID_RE)
    assert.deepEqual(r.manifest.files.map((f) => f.path).sort(), ['SMARTPI_SETUP.md', 'commands.csv', 'park_voice_uart.h', 'smartpi_plan.json', 'FLASH_WIRING_TODO.md'].sort())
    for (const f of r.manifest.files) { const b = readFileSync(path.join(r.dir, f.path)); assert.equal(b.length, f.size) }
    const md = readFileSync(path.join(r.dir, 'SMARTPI_SETUP.md'), 'utf8')
    assert.match(md, /smartpi\.cn/); assert.match(md, /测试公园/); assert.match(md, /AA 55 01 5B 55 AA/)
    assert.match(md, /不再作为交付方案/)
    const csv = readFileSync(path.join(r.dir, 'commands.csv'), 'utf8')
    assert.ok(csv.includes('AA 55 02 58 55 AA'))
    const r2 = sp.exportSmartPiBundle(cfg(), { outDir: tmp, now: FIXED })
    assert.notEqual(r2.id, r.id) // 同一时刻也不覆盖，随机后缀重试
    assert.equal(readdirSync(tmp).length, 2)
    const list = sp.listSmartPiBundles(tmp)
    assert.equal(list.length, 2)
    assert.equal(list[0].files, 5)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('exportSmartPiBundle：非法配置不创建目录；缺 outDir 报错', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sp-test-'))
  try {
    assert.throws(() => sp.exportSmartPiBundle(cfg({ commands: [] }), { outDir: tmp, now: FIXED }))
    assert.equal(readdirSync(tmp).length, 0)
    assert.throws(() => sp.exportSmartPiBundle(cfg(), { now: FIXED }))
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('生成的头文件可被 C 编译器编译并通过帧校验', { skip: process.platform !== 'darwin' }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sp-cc-'))
  try {
    const r = sp.exportSmartPiBundle(cfg(), { outDir: tmp, now: FIXED })
    const c = [
      '#include <stdint.h>', '#include "park_voice_uart.h"',
      'static uint8_t f1[6]={0xAA,0x55,0x01,0x5B,0x55,0xAA}; static uint8_t f2[6]={0xAA,0x55,0x02,0x58,0x55,0xAA}; static uint8_t bad[6]={0xAA,0x55,0x01,0x00,0x55,0xAA};',
      'int main(void){ if(park_voice_parse(f1,6)!=1) return 1; if(park_voice_parse(f2,6)!=2) return 2; if(park_voice_parse(bad,6)!=0) return 3; if(park_voice_parse(0,0)!=0) return 4; return 0; }',
    ].join('\n')
    execFileSync('cc', ['-std=c99', '-Wall', '-Wextra', '-Werror', '-I', r.dir, '-x', 'c', '-', '-o', path.join(tmp, 't')], { input: c })
    execFileSync(path.join(tmp, 't'))
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('CI-03T：用户确认型号后为默认，步骤含平台入口与官方烧录参考，SU-03T 不误带该段', () => {
  const plan = sp.buildSmartPiPlan(cfg(), { now: FIXED })
  assert.equal(plan.model, 'CI-03T')
  const guide = sp.renderStepGuide(plan)
  for (const token of ['离线语音 → CI-03T 系列', 'PACK_UPDATE_TOOL.exe', 'TXD→B6(RX0)', 'RXD→B5(TX0)', 'help.aimachip.com/docs/offline_ci03t', '不带 update 后缀']) {
    assert.ok(guide.includes(token), `缺少 CI-03T 指引：${token}`)
  }
  assert.ok(guide.includes('本文件只给填写清单与协议，不包含账号、OneNET AccessKey、WiFi 密码'))
  const su = sp.renderStepGuide({ ...plan, model: 'SU-03T' })
  assert.ok(!su.includes('CI-03T 专用参考'))
  assert.ok(!su.includes('help.aimachip.com/docs/offline_ci03t'))
})
