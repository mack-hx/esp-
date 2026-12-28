/**
 * @file config-store.test.mjs
 * @brief lib/config-store.mjs 单元测试：持久化、权限、脱敏、环境变量覆盖、client() 选择
 *
 * 全部使用临时目录与假密钥，不读取真实配置、不访问网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ConfigStore } from '../lib/config-store.mjs'
import { API_BASE_DEFAULT, OneNetClient } from '../lib/onenet.mjs'

/** 假产品级 AccessKey（Base64 文本） */
const PRODUCT_KEY = 'ZmFrZS1wcm9kdWN0LWtleS0wMTIzNDU2Nzg5'
/** 假设备级 AccessKey（Base64 文本） */
const DEVICE_KEY = Buffer.from('fake-device-key-abcdefghij').toString('base64')
/** 带 '=' 填充的假 AccessKey */
const PADDED_KEY = 'eA=='
const STATUS_KEYS = ['apiBase', 'configured', 'deviceName', 'hasDeviceKey', 'hasProductKey', 'keySource', 'productId', 'source', 'updatedAt'].sort()

/** 在独立临时目录里跑测试，结束后清理 */
function withTmp(fn) {
  return async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'onenet-store-test-'))
    try {
      await fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** 解析 token 为 key → value（value 仍是 URL 编码形态） */
function parseToken(token) {
  const out = {}
  for (const part of token.split('&')) {
    const i = part.indexOf('=')
    out[part.slice(0, i)] = part.slice(i + 1)
  }
  return out
}

/** 用 node:crypto 独立算签名 */
function expectedSign(et, res, keyB64) {
  return createHmac('sha1', Buffer.from(keyB64, 'base64')).update(`${et}\nsha1\n${res}\n2018-10-31`).digest('base64')
}

/** 断言 status 对象里不含任何密钥线索 */
function assertRedacted(status, secrets, extraForbidden = []) {
  const s = JSON.stringify(status)
  for (const secret of secrets) {
    assert.ok(!s.includes(secret), `status 不应包含密钥：${secret}`)
    assert.ok(!s.includes(secret.slice(0, 6)), `status 不应包含密钥前缀：${secret.slice(0, 6)}`)
  }
  for (const word of extraForbidden) assert.ok(!s.includes(word), `status 不应包含 ${word}`)
  assert.ok(!/accesskey/i.test(s), 'status 字段名也不应出现 AccessKey')
}

/* ===================== 初始 / 未配置 ===================== */

test('未配置：status/load/effective 均为空且不写文件，client() 抛 OneNET 未配置…', withTmp((dir) => {
  const dataDir = path.join(dir, 'data')
  const store = new ConfigStore({ dataDir, env: {} })

  assert.equal(store.file, path.join(dataDir, 'onenet.json'))
  assert.deepEqual(store.status(), {
    configured: false,
    productId: '',
    deviceName: '',
    keySource: null,
    hasProductKey: false,
    hasDeviceKey: false,
    apiBase: API_BASE_DEFAULT,
    source: 'none',
    updatedAt: null,
  })
  assert.deepEqual(store.load(), {
    productId: '',
    deviceName: '',
    productAccessKey: '',
    deviceAccessKey: '',
    apiBase: API_BASE_DEFAULT,
    updatedAt: null,
    source: 'none',
  })
  const eff = store.effective()
  assert.deepEqual(eff, {
    configured: false,
    productId: '',
    deviceName: '',
    keyLevel: null,
    apiBase: API_BASE_DEFAULT,
    reason: 'OneNET 未配置：缺少 productId、deviceName、AccessKey（产品级或设备级至少填一个）',
  })
  assert.throws(() => store.client(), (err) => err instanceof Error && /^OneNET 未配置/.test(err.message) && /productId/.test(err.message))
  assert.equal(existsSync(dataDir), false, '只读操作不应创建 dataDir 或文件')
}));

test('ConfigStore 构造：缺 dataDir 抛中文错误', () => {
  assert.throws(() => new ConfigStore({}), /ConfigStore 需要 dataDir/)
  assert.throws(() => new ConfigStore({ dataDir: '   ' }), /ConfigStore 需要 dataDir/)
});

/* ===================== save / 脱敏 / 文件权限 ===================== */

test('save(product级)：status 严格脱敏，文件 0600，目录 0700，无临时文件残留，密钥去空白并保留末尾 =', withTmp((dir) => {
  const dataDir = path.join(dir, 'nested', 'data')
  const store = new ConfigStore({ dataDir, env: {} })
  const st = store.save({
    productId: '  pid-001  ',
    deviceName: ' dev-main ',
    productAccessKey: `  ${PRODUCT_KEY}\n`,
    deviceAccessKey: `\t${PADDED_KEY}  `,
    apiBase: 'https://iot-api.heclouds.com/',
  })

  assert.deepEqual(Object.keys(st).sort(), STATUS_KEYS, 'status 字段集合固定')
  assert.equal(st.configured, true)
  assert.equal(st.productId, 'pid-001')
  assert.equal(st.deviceName, 'dev-main')
  assert.equal(st.keySource, 'product')
  assert.equal(st.hasProductKey, true)
  assert.equal(st.hasDeviceKey, true)
  assert.equal(st.apiBase, API_BASE_DEFAULT)
  assert.equal(st.source, 'file')
  assert.equal(typeof st.updatedAt, 'string')
  assert.ok(!Number.isNaN(Date.parse(st.updatedAt)), 'updatedAt 是合法 ISO 时间')

  // 脱敏：status 的任何字段都不含密钥字符/前缀/长度线索
  assertRedacted(st, [PRODUCT_KEY, PADDED_KEY, Buffer.from(PRODUCT_KEY, 'base64').toString()], [DEVICE_KEY])
  assert.equal(st.keySource.length, 'product'.length)

  // 文件权限
  assert.equal(statSync(store.file).mode & 0o777, 0o600, '配置文件权限必须是 0600')
  assert.equal(statSync(dataDir).mode & 0o777, 0o700, '数据目录权限必须是 0700')
  assert.deepEqual(readdirSync(dataDir), ['onenet.json'], '原子写入后不应残留 .tmp 文件')

  // 文件内容：完整保存，密钥已去空白、末尾 = 保留
  const onDisk = JSON.parse(readFileSync(store.file, 'utf8'))
  assert.equal(onDisk.productId, 'pid-001')
  assert.equal(onDisk.deviceName, 'dev-main')
  assert.equal(onDisk.productAccessKey, PRODUCT_KEY)
  assert.equal(onDisk.deviceAccessKey, PADDED_KEY)
  assert.equal(onDisk.apiBase, API_BASE_DEFAULT)
  assert.equal(onDisk.updatedAt, st.updatedAt)

  // load() 返回含密钥完整配置（仅服务端）
  const full = store.load()
  assert.equal(full.productId, 'pid-001')
  assert.equal(full.deviceName, 'dev-main')
  assert.equal(full.productAccessKey, PRODUCT_KEY)
  assert.equal(full.deviceAccessKey, PADDED_KEY)
  assert.equal(full.apiBase, API_BASE_DEFAULT)
  assert.equal(full.updatedAt, st.updatedAt)
  assert.equal(full.source, 'file')
}));

test('持久化：新实例从同一文件重新加载，status/load/effective 一致', withTmp((dir) => {
  const store1 = new ConfigStore({ dataDir: dir, env: {} })
  const st1 = store1.save({ productId: 'pid-9', deviceName: 'dev-9', productAccessKey: PRODUCT_KEY, deviceAccessKey: DEVICE_KEY })

  const store2 = new ConfigStore({ dataDir: dir, env: {} })
  assert.deepEqual(store2.status(), st1)
  assert.deepEqual(store2.load(), store1.load())
  assert.deepEqual(store2.effective(), {
    configured: true,
    productId: 'pid-9',
    deviceName: 'dev-9',
    keyLevel: 'product',
    apiBase: API_BASE_DEFAULT,
  })
  assert.ok(!('reason' in store2.effective()), '已配置时 effective 不带 reason')
  const s = JSON.stringify(store2.effective())
  assert.ok(!s.includes(PRODUCT_KEY) && !s.includes(DEVICE_KEY) && !s.includes(PADDED_KEY), 'effective 不含密钥')
}));

test('save 合并语义：缺省 / undefined 保持原值，只改给出的字段', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  const st1 = store.save({ productId: 'pid-1', deviceName: 'dev-1', productAccessKey: PRODUCT_KEY, deviceAccessKey: DEVICE_KEY, apiBase: 'https://example.com/base' })

  const st2 = store.save({ productId: '  pid-2  ' })
  assert.equal(st2.productId, 'pid-2')
  assert.equal(st2.deviceName, 'dev-1')
  assert.equal(st2.keySource, 'product')
  assert.equal(st2.hasProductKey, true)
  assert.equal(st2.hasDeviceKey, true)
  assert.equal(st2.apiBase, 'https://example.com/base')
  assert.ok(Date.parse(st2.updatedAt) >= Date.parse(st1.updatedAt))

  const st3 = store.save({ productAccessKey: undefined, deviceName: undefined, apiBase: undefined })
  assert.equal(st3.productId, 'pid-2')
  assert.equal(st3.deviceName, 'dev-1')
  assert.equal(st3.hasProductKey, true)
  assert.equal(st3.hasDeviceKey, true)
  assert.equal(st3.apiBase, 'https://example.com/base')

  store.save({})
  const full = store.load()
  assert.equal(full.productAccessKey, PRODUCT_KEY)
  assert.equal(full.deviceAccessKey, DEVICE_KEY)
  assert.equal(full.productId, 'pid-2')
}));

test('save 清空语义：空字符串（或纯空白）清空该字段；apiBase 空串恢复默认', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  store.save({ productId: 'pid-1', deviceName: 'dev-1', productAccessKey: PRODUCT_KEY, deviceAccessKey: DEVICE_KEY, apiBase: 'http://127.0.0.1:18080' })
  assert.equal(store.status().apiBase, 'http://127.0.0.1:18080')

  // 清产品级 key → 回退设备级
  const st1 = store.save({ productAccessKey: '' })
  assert.equal(st1.hasProductKey, false)
  assert.equal(st1.hasDeviceKey, true)
  assert.equal(st1.keySource, 'device')
  assert.equal(st1.configured, true)
  assert.equal(store.load().productAccessKey, '')
  assert.equal(store.load().deviceAccessKey, DEVICE_KEY)

  // 清设备级 key → 无 key，未配置
  const st2 = store.save({ deviceAccessKey: '   ' })
  assert.equal(st2.hasDeviceKey, false)
  assert.equal(st2.keySource, null)
  assert.equal(st2.configured, false)
  assert.equal(store.load().deviceAccessKey, '')
  assert.equal(store.load().productAccessKey, '')
  assert.throws(() => store.client(), /OneNET 未配置/)

  // 清 id
  const st3 = store.save({ productId: '', deviceName: '   ' })
  assert.equal(st3.productId, '')
  assert.equal(st3.deviceName, '')
  assert.equal(st3.configured, false)

  // 重新配置后清空 apiBase → 恢复默认
  store.save({ productId: 'pid-1', deviceName: 'dev-1', productAccessKey: PRODUCT_KEY })
  const st4 = store.save({ apiBase: '' })
  assert.equal(st4.apiBase, API_BASE_DEFAULT)
  assert.equal(st4.source, 'file')
  const st5 = store.save({ apiBase: null })
  assert.equal(st5.apiBase, API_BASE_DEFAULT)
}));

/* ===================== 环境变量覆盖 ===================== */

test('env 覆盖：环境变量字段优先，其余取文件；source=env；updatedAt 仍来自文件', withTmp((dir) => {
  const fileStore = new ConfigStore({ dataDir: dir, env: {} })
  const fileSt = fileStore.save({ productId: 'pid-file', deviceName: 'dev-file', deviceAccessKey: DEVICE_KEY })

  const envStore = new ConfigStore({
    dataDir: dir,
    env: {
      ONENET_PRODUCT_ID: '  pid-env  ',
      ONENET_PRODUCT_KEY: ` ${PRODUCT_KEY} `,
      ONENET_DEVICE_NAME: '   ', // 空白视为未设置
      ONENET_DEVICE_KEY: '',
      UNRELATED: 'x',
    },
  })
  const st = envStore.status()
  assert.equal(st.configured, true)
  assert.equal(st.productId, 'pid-env')
  assert.equal(st.deviceName, 'dev-file')
  assert.equal(st.keySource, 'product')
  assert.equal(st.hasProductKey, true)
  assert.equal(st.hasDeviceKey, true)
  assert.equal(st.source, 'env')
  assert.equal(st.updatedAt, fileSt.updatedAt)
  assertRedacted(st, [PRODUCT_KEY, DEVICE_KEY, PADDED_KEY])

  const full = envStore.load()
  assert.equal(full.productId, 'pid-env')
  assert.equal(full.productAccessKey, PRODUCT_KEY)
  assert.equal(full.deviceName, 'dev-file')
  assert.equal(full.deviceAccessKey, DEVICE_KEY)
  assert.equal(full.source, 'env')

  assert.deepEqual(envStore.effective(), {
    configured: true,
    productId: 'pid-env',
    deviceName: 'dev-file',
    keyLevel: 'product',
    apiBase: API_BASE_DEFAULT,
  })

  // save 只写文件字段，不把 env 值写进文件
  envStore.save({ deviceName: ' dev-new ' })
  const onDisk = JSON.parse(readFileSync(path.join(dir, 'onenet.json'), 'utf8'))
  assert.equal(onDisk.productId, 'pid-file')
  assert.equal(onDisk.productAccessKey, '')
  assert.equal(onDisk.deviceName, 'dev-new')
  assert.equal(envStore.load().productId, 'pid-env', 'env 仍优先')
  assert.equal(envStore.load().deviceName, 'dev-new')
  assert.equal(envStore.load().deviceAccessKey, DEVICE_KEY)
}));

test('env 单独配置（无文件）：source=env，updatedAt=null，可构造 client', withTmp((dir) => {
  const store = new ConfigStore({
    dataDir: dir,
    env: { ONENET_PRODUCT_ID: 'pid-env', ONENET_DEVICE_NAME: 'dev-env', ONENET_DEVICE_KEY: PADDED_KEY },
  })
  const st = store.status()
  assert.equal(st.configured, true)
  assert.equal(st.source, 'env')
  assert.equal(st.updatedAt, null)
  assert.equal(st.keySource, 'device')
  assert.equal(st.hasProductKey, false)
  assert.equal(st.hasDeviceKey, true)
  assert.equal(existsSync(store.file), false)

  const client = store.client()
  assert.equal(client.keyLevel, 'device')
  assert.equal(client.productId, 'pid-env')
  assert.equal(client.deviceName, 'dev-env')
  assert.equal(client.keyLevel, 'device')
}));

/* ===================== clear ===================== */

test('clear()：删除文件 → status 回到未配置；重复 clear 不报错', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  store.save({ productId: 'pid-1', deviceName: 'dev-1', productAccessKey: PRODUCT_KEY, apiBase: 'http://localhost:9999' })
  assert.equal(existsSync(store.file), true)

  const st = store.clear()
  assert.equal(existsSync(store.file), false)
  assert.deepEqual(st, {
    configured: false,
    productId: '',
    deviceName: '',
    keySource: null,
    hasProductKey: false,
    hasDeviceKey: false,
    apiBase: API_BASE_DEFAULT,
    source: 'none',
    updatedAt: null,
  })
  assert.equal(store.clear().configured, false, '文件不存在时 clear 也不报错')
  assert.throws(() => store.client(), /OneNET 未配置/)
}));

test('clear() 后环境变量仍生效', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: { ONENET_PRODUCT_ID: 'pid-env', ONENET_DEVICE_NAME: 'dev-env', ONENET_PRODUCT_KEY: PRODUCT_KEY } })
  store.save({ productId: 'pid-file', deviceName: 'dev-file' })
  assert.equal(existsSync(store.file), true, 'save 应写入文件')
  assert.equal(store.status().source, 'env', 'env 覆盖时 source 为 env')
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).productId, 'pid-file', '文件里仍是文件自身的值')

  const st = store.clear()
  assert.equal(existsSync(store.file), false)
  assert.equal(st.source, 'env')
  assert.equal(st.configured, true)
  assert.equal(st.productId, 'pid-env')
  assert.equal(st.deviceName, 'dev-env')
  assert.equal(st.updatedAt, null)
}));

/* ===================== client() / effective() ===================== */

function okJsonFetch(calls) {
  return async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ code: 0, msg: 'succ', data: [] }) }
  }
}

test('client()：产品级 key 优先 → keyLevel=product，token 的 res 为 products/{pid}，签名用产品级 key', withTmp(async (dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  store.save({ productId: 'pid-1', deviceName: 'dev 1', productAccessKey: PRODUCT_KEY, deviceAccessKey: DEVICE_KEY })
  const eff = store.effective()
  assert.equal(eff.keyLevel, 'product')

  // 临时替换全局 fetch，验证 store.client() 产出的客户端确实用产品级 key 签 products/pid-1
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = okJsonFetch(calls)
  let client
  try {
    client = store.client()
    assert.ok(client instanceof OneNetClient)
    assert.equal(client.keyLevel, 'product')
    assert.equal(client.productId, 'pid-1')
    assert.equal(client.deviceName, 'dev 1')
    assert.equal(client.apiBase, API_BASE_DEFAULT)
    const res = await client.queryProperty()
    assert.equal(res.ok, true)
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://iot-api.heclouds.com/thingmodel/query-device-property?product_id=pid-1&device_name=dev%201')
  const token = calls[0].init.headers.Authorization
  assert.ok(!token.includes(PRODUCT_KEY), 'token 只含签名，不含密钥明文')
  const p = parseToken(token)
  assert.equal(p.res, encodeURIComponent('products/pid-1'))
  const et = Number(p.et)
  assert.ok(et >= Math.floor(Date.now() / 1000) + 3590 && et <= Math.floor(Date.now() / 1000) + 3610, 'et ≈ now + 3600s')
  assert.equal(p.sign, encodeURIComponent(expectedSign(et, 'products/pid-1', PRODUCT_KEY)))
  assert.notEqual(p.sign, encodeURIComponent(expectedSign(et, 'products/pid-1', DEVICE_KEY)), '不能用设备级 key 签名')
}));

test('client()：只有设备级 key → keyLevel=device，token res 到设备，签名用设备级 key；自定义本机 apiBase 透传', withTmp(async (dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  store.save({ productId: 'pid-1', deviceName: 'dev 1', deviceAccessKey: DEVICE_KEY, apiBase: 'http://127.0.0.1:9000/' })
  const eff = store.effective()
  assert.equal(eff.keyLevel, 'device')
  assert.equal(eff.apiBase, 'http://127.0.0.1:9000')

  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = okJsonFetch(calls)
  let client
  try {
    client = store.client()
    assert.equal(client.keyLevel, 'device')
    assert.equal(client.productId, 'pid-1')
    assert.equal(client.deviceName, 'dev 1')
    assert.equal(client.apiBase, 'http://127.0.0.1:9000')
    await client.queryProperty()
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(calls[0].url, 'http://127.0.0.1:9000/thingmodel/query-device-property?product_id=pid-1&device_name=dev%201')
  const p = parseToken(calls[0].init.headers.Authorization)
  assert.equal(p.res, encodeURIComponent('products/pid-1/devices/dev 1'))
  assert.equal(p.sign, encodeURIComponent(expectedSign(Number(p.et), 'products/pid-1/devices/dev 1', DEVICE_KEY)))
}));

test('未配置完整：effective 给出 reason，client() 抛错且不回显密钥', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  store.save({ productId: 'pid-1', productAccessKey: PRODUCT_KEY })
  let eff = store.effective()
  assert.equal(eff.configured, false)
  assert.equal(eff.keyLevel, 'product')
  assert.match(eff.reason, /缺少 deviceName/)
  assert.ok(!JSON.stringify(eff).includes(PRODUCT_KEY))
  assert.throws(() => store.client(), (err) => /^OneNET 未配置/.test(err.message) && /deviceName/.test(err.message))

  store.save({ deviceName: 'dev-1', productAccessKey: '' })
  eff = store.effective()
  assert.equal(eff.configured, false)
  assert.equal(eff.keyLevel, null)
  assert.match(eff.reason, /AccessKey/)
  assert.throws(() => store.client(), (err) => /^OneNET 未配置/.test(err.message) && /AccessKey/.test(err.message))

  store.save({ productId: '', deviceAccessKey: DEVICE_KEY })
  eff = store.effective()
  assert.equal(eff.configured, false)
  assert.equal(eff.keyLevel, 'device')
  assert.match(eff.reason, /缺少 productId/)
  assert.throws(() => store.client(), (err) => err instanceof Error && /^OneNET 未配置/.test(err.message) && /productId/.test(err.message))
}));

/* ===================== save 校验 / 原子性 / 防污染 ===================== */

test('save 拒绝非法 patch / 字段类型错误 / 非法 apiBase，且不改动已有文件', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  store.save({ productId: 'pid-1', deviceName: 'dev-1', productAccessKey: PRODUCT_KEY })
  const before = readFileSync(store.file, 'utf8')

  for (const bad of [null, undefined, [], 'str', 42]) {
    assert.throws(() => store.save(bad), /patch 必须是对象/)
  }
  assert.throws(() => store.save({ productId: 123 }), /productId 必须是字符串/)
  assert.throws(() => store.save({ deviceName: ['x'] }), /deviceName 必须是字符串/)
  assert.throws(() => store.save({ productAccessKey: 42 }), /productAccessKey 必须是字符串/)
  assert.throws(() => store.save({ deviceAccessKey: {} }), /deviceAccessKey 必须是字符串/)
  for (const bad of ['http://example.com', 'http://192.168.1.5:80', 'ftp://example.com', 'not a url', 'https://u:p@example.com', 'https://example.com?x=1', 'https://example.com#h', 123, true, ['https://x.com']]) {
    assert.throws(() => store.save({ apiBase: bad }), /apiBase/, `应拒绝 apiBase=${String(bad)}`)
  }
  assert.equal(readFileSync(store.file, 'utf8'), before, '校验失败不得改动文件')
  assert.equal(store.load().productId, 'pid-1')
  assert.equal(store.load().apiBase, API_BASE_DEFAULT)
}));

test('save 校验失败时不新建文件 / 不新建目录', withTmp((dir) => {
  const dataDir = path.join(dir, 'fresh')
  const store = new ConfigStore({ dataDir, env: {} })
  assert.throws(() => store.save({ productId: 'p', apiBase: 'http://example.com' }), /apiBase/)
  assert.equal(existsSync(dataDir), false)
  assert.equal(existsSync(store.file), false)
}));

test('save 忽略未知字段，不搞原型污染，不把未知字段写入文件', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  const patch = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted2":"yes"}},"foo":"bar","accessKey":"evil","productId":"  pid-x  "}')
  const st = store.save(patch)
  assert.equal(st.productId, 'pid-x')
  assert.equal(({}).polluted, undefined)
  assert.equal(({}).polluted2, undefined)
  assert.equal(Object.prototype.polluted, undefined)
  assert.equal(store.load().productAccessKey, '')
  assert.equal(store.load().deviceAccessKey, '')
  assert.deepEqual(Object.keys(store.load()).sort(), ['apiBase', 'deviceAccessKey', 'deviceName', 'productAccessKey', 'productId', 'source', 'updatedAt'])

  const onDiskText = readFileSync(store.file, 'utf8')
  assert.ok(!onDiskText.includes('foo'))
  assert.ok(!onDiskText.includes('evil'))
  assert.ok(!onDiskText.includes('polluted'))
  const onDisk = JSON.parse(onDiskText)
  assert.deepEqual(Object.keys(onDisk).sort(), ['apiBase', 'deviceAccessKey', 'deviceName', 'productAccessKey', 'productId', 'updatedAt'])
}));

test('配置文件损坏：load() 抛中文错误', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  writeFileSync(store.file, '{not json', { mode: 0o600 })
  assert.throws(() => store.load(), /OneNET 配置文件损坏/)
  writeFileSync(store.file, '[1,2,3]', { mode: 0o600 })
  assert.throws(() => store.load(), /OneNET 配置文件损坏/)
}));

test('多次 save 后目录里仍只有 onenet.json（原子写不残留临时文件）', withTmp((dir) => {
  const store = new ConfigStore({ dataDir: dir, env: {} })
  for (let i = 0; i < 5; i++) store.save({ productId: `pid-${i}`, deviceName: 'dev', productAccessKey: PRODUCT_KEY })
  assert.deepEqual(readdirSync(dir), ['onenet.json'])
  assert.equal(store.load().productId, 'pid-4')
  assert.equal(statSync(store.file).mode & 0o777, 0o600)
}));
