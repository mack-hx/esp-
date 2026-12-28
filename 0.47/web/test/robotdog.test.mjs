// 平衡机器狗主题与真实平台回读对齐测试（不联网、不烧录、不触碰 generated/）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { robotDogDefaults, validateConfig, listTargets } from '../voice/schema.mjs'
import { buildSmartPiPlan } from '../voice/smartpi.mjs'

const OLD_THEME = ['公园', '导览', '星语', '荷花池', '游园', '台灯']

test('robotDogDefaults：9 条真实回读问答，纯离线不控车', () => {
  const d = robotDogDefaults()
  assert.equal(d.parkName, '平衡机器狗')
  assert.equal(d.wakeWord, '你好小星')
  assert.equal(d.commands.length, 9)
  assert.deepEqual(d.commands.map((c) => c.id), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  for (const c of d.commands) {
    assert.equal(c.action.type, 'none')
    assert.equal(c.replyTrack, 0)
    assert.ok(c.phrase.length > 0 && c.replyText.length > 0)
  }
  assert.equal(d.commands[0].phrase, '打个招呼|跟我打个招呼')
  assert.equal(d.commands[0].replyText, '汪！你好呀，我是平衡机器狗小星。')
  assert.match(d.commands[3].replyText, /还没有连接机器狗的运动控制板/)
  assert.equal(d.commands[8].replyText, '再见，记得再来找小星玩。')
  assert.equal(d.voiceLines.bootAnnouncement.timeoutSec, 10)
  assert.deepEqual(d.voiceLines.wakeReplies, ['汪，我在，小星随时待命。', '你好，我是平衡机器狗小星。', '我在，想和小星聊点什么？'])
  assert.equal(d.voiceLines.exitReply, '好的，小星先休息，再见。')
})

test('robotDogDefaults：每次新对象、通过旧配置校验、不含旧主题', () => {
  const a = robotDogDefaults()
  const b = robotDogDefaults()
  a.commands[0].replyText = 'changed'
  assert.notEqual(b.commands[0].replyText, 'changed')
  const r = validateConfig(robotDogDefaults())
  assert.equal(r.ok, true, JSON.stringify(r.errors || []))
  assert.equal(r.value.commands.length, 9)
  assert.ok(r.value.commands.every((c) => c.action.type === 'none'))
  const text = JSON.stringify(b) + listTargets().map((t) => t.name + t.description).join('')
  for (const word of OLD_THEME) assert.ok(!text.includes(word), `仍含旧主题 ${word}`)
})

test('robotDogDefaults → SmartPi 计划：9 条预览、产品名正确、无凭据/无控制标识', () => {
  const d = robotDogDefaults()
  d.wifi = { ssid: 'wifi-secret-ssid', password: 'wifi-secret-pass' }
  d.productAccessKey = 'SECRET_AK'
  d.productId = 'SECRET_PID'
  const plan = buildSmartPiPlan({ parkName: d.parkName, wakeWord: d.wakeWord, model: 'CI-03T', hardware: d.hardware, commands: d.commands })
  assert.equal(plan.parkName, '平衡机器狗')
  assert.equal(plan.model, 'CI-03T')
  assert.equal(plan.commands.length, 9)
  assert.equal(plan.commands[0].frameHex, 'AA 55 01 5B 55 AA')
  assert.ok(plan.commands.every((c) => c.action.type === 'none'))
  const text = JSON.stringify(plan)
  for (const secret of ['wifi-secret-ssid', 'wifi-secret-pass', 'SECRET_AK', 'SECRET_PID']) assert.ok(!text.includes(secret))
  for (const word of OLD_THEME) assert.ok(!text.includes(word), `计划仍含旧主题 ${word}`)
})
