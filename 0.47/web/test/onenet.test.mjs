/**
 * @file onenet.test.mjs
 * @brief lib/onenet.mjs 单元测试：token 算法、请求封装、鉴权校时重试、服务应答保留
 *
 * 全部使用假密钥与注入的假 fetch，不访问真实 OneNET。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { API_BASE_DEFAULT, OneNetError, OneNetClient, buildToken, normalizeApiBase } from '../lib/onenet.mjs'

/** 测试用假 AccessKey（Base64 文本，无 '=' 填充） */
const FAKE_KEY = 'ZmFrZS1wcm9kdWN0LWtleS0wMTIzNDU2Nzg5'
/** 带 '=' 填充的假 AccessKey（解码为单字节 0x78） */
const PADDED_KEY = 'eA=='
const PRODUCT_ID = 'pid123'
const DEVICE_NAME = 'dev main'
/** 固定注入时钟：2023-11-14T22:13:20.123Z */
const NOW_MS = 1700000000123
const NOW_ET = 1700003600

/** python3 hmac/hashlib 独立算出的产品级 token 基准值 */
const GOLDEN_PRODUCT_TOKEN =
  'version=2018-10-31&res=products%2Fpid123&et=1700003600&method=sha1&sign=WBAeO3Bl8DGtZUV1yPq82sk0ZIo%3D'
/** python3 hmac/hashlib 独立算出的设备级 token 基准值（设备名含空格） */
const GOLDEN_DEVICE_TOKEN =
  'version=2018-10-31&res=products%2Fpid123%2Fdevices%2Fdev%20main&et=1700003600&method=sha1&sign=AA1iR7eNg5Q16t4VGo2XcaFukWo%3D'

/** 用 node:crypto 独立计算签名（不调用被测 buildToken） */
function expectedSign(et, res, keyB64 = FAKE_KEY) {
  return createHmac('sha1', Buffer.from(keyB64, 'base64')).update(`${et}\nsha1\n${res}\n2018-10-31`).digest('base64')
}

/** 解析 token 为 key → value（只拆 & 与第一个 =，value 已是编码后形态） */
function parseToken(token) {
  const out = {}
  for (const part of token.split('&')) {
    const i = part.indexOf('=')
    out[part.slice(0, i)] = part.slice(i + 1)
  }
  return out
}

/** 构造假 Response（只需 ok/status/headers.get/text） */
function makeRes({ status = 200, body = {}, dateHeader = null, headers = {} } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const all = { ...headers }
  if (dateHeader) all.date = dateHeader
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const k = Object.keys(all).find((x) => x.toLowerCase() === String(name).toLowerCase())
        return k ? all[k] : null
      },
    },
    text: async () => text,
  }
}

/** 构造按顺序返回预设响应的假 fetch；元素为 Error 时抛出，为函数时调用 */
function makeFetch(responses) {
  const calls = []
  const fn = async (url, init) => {
    const i = calls.length
    calls.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      body: init.body,
      signal: init.signal,
    })
    const r = responses[Math.min(i, responses.length - 1)]
    if (typeof r === 'function') return r(url, init)
    if (r instanceof Error) throw r
    return r
  }
  fn.calls = calls
  return fn
}

/** 构造注入假 fetch 的客户端 */
function makeClient(fetchImpl, overrides = {}) {
  return new OneNetClient({
    productId: PRODUCT_ID,
    deviceName: DEVICE_NAME,
    accessKey: FAKE_KEY,
    keyLevel: 'product',
    fetchImpl,
    now: () => NOW_MS,
    ...overrides,
  })
}

/** 断言错误对象里没有任何形式的密钥明文 */
function assertNoKeyLeak(err, key = FAKE_KEY) {
  const haystacks = [String(err.message), String(err.msg), String(err.stack || '')]
  for (const h of haystacks) {
    assert.ok(!h.includes(key), `错误信息不应包含 AccessKey：${h}`)
    const head = key.slice(0, 12)
    assert.ok(!h.includes(head), `错误信息不应包含 AccessKey 前缀：${h}`)
  }
}

/* ===================== buildToken ===================== */

test('buildToken: 产品级 token 与 Python 基准值 / node:crypto 独立计算一致', () => {
  const token = buildToken({ productId: PRODUCT_ID, deviceName: DEVICE_NAME, accessKey: FAKE_KEY, keyLevel: 'product', nowMs: NOW_MS })
  assert.equal(token, GOLDEN_PRODUCT_TOKEN)

  // 独立重算
  const et = Math.floor(NOW_MS / 1000) + 3600
  const res = `products/${PRODUCT_ID}`
  const sign = expectedSign(et, res)
  const expected = `version=2018-10-31&res=${encodeURIComponent(res)}&et=${et}&method=sha1&sign=${encodeURIComponent(sign)}`
  assert.equal(token, expected)

  assert.ok(token.includes('res=products%2Fpid123&'), 'res 里的 / 必须编码为 %2F')
  assert.equal(et, NOW_ET)
  assert.equal(et, Math.floor(NOW_MS / 1000) + 3600)
  assert.ok(token.includes('&et=1700003600&'))
  const p = parseToken(token)
  assert.equal(p.sign, encodeURIComponent(sign))
});

test('buildToken: 设备级 token 与基准值一致，res 为 products/{pid}/devices/{name}', () => {
  const token = buildToken({ productId: PRODUCT_ID, deviceName: DEVICE_NAME, accessKey: FAKE_KEY, keyLevel: 'device', nowMs: NOW_MS })
  assert.equal(token, GOLDEN_DEVICE_TOKEN)
  assert.ok(token.includes('res=products%2Fpid123%2Fdevices%2Fdev%20main&'))
  const p = parseToken(token)
  const et = Math.floor(NOW_MS / 1000) + 3600
  assert.equal(p.sign, encodeURIComponent(expectedSign(et, `products/${PRODUCT_ID}/devices/${DEVICE_NAME}`)))
});

test('buildToken: 自定义 ttlSec 改变 et；产品级与设备级签名不同', () => {
  const token = buildToken({ productId: PRODUCT_ID, deviceName: 'dev', accessKey: FAKE_KEY, keyLevel: 'product', nowMs: NOW_MS, ttlSec: 60 })
  assert.equal(parseToken(token).et, String(Math.floor(NOW_MS / 1000) + 60))
  const product = buildToken({ productId: PRODUCT_ID, deviceName: DEVICE_NAME, accessKey: FAKE_KEY, keyLevel: 'product', nowMs: NOW_MS })
  const device = buildToken({ productId: PRODUCT_ID, deviceName: DEVICE_NAME, accessKey: FAKE_KEY, keyLevel: 'device', nowMs: NOW_MS })
  assert.notEqual(product, device)
  assert.notEqual(parseToken(product).sign, parseToken(device).sign)
});

test('buildToken: AccessKey 容忍前后空白并保留末尾 = 填充', () => {
  const token = buildToken({ productId: PRODUCT_ID, deviceName: DEVICE_NAME, accessKey: `  ${PADDED_KEY}\n`, keyLevel: 'product', nowMs: NOW_MS })
  const p = parseToken(token)
  const sign = expectedSign(NOW_ET, `products/${PRODUCT_ID}`, PADDED_KEY)
  assert.equal(p.sign, encodeURIComponent(sign))
  assert.equal(p.res, `products%2F${PRODUCT_ID}`)
});

test('buildToken: 产品级签名不要求 deviceName；设备级缺 deviceName 抛中文错误', () => {
  const token = buildToken({ productId: PRODUCT_ID, accessKey: FAKE_KEY, keyLevel: 'product', nowMs: NOW_MS })
  assert.equal(token, GOLDEN_PRODUCT_TOKEN)
  assert.throws(() => buildToken({ productId: PRODUCT_ID, accessKey: FAKE_KEY, keyLevel: 'device', nowMs: NOW_MS }), /设备级鉴权缺少 deviceName/)
  assert.throws(() => buildToken({ productId: PRODUCT_ID, deviceName: '   ', accessKey: FAKE_KEY, keyLevel: 'device', nowMs: NOW_MS }), /设备级鉴权缺少 deviceName/)
});

test('buildToken: 输入校验抛清晰中文错误且不回显密钥', () => {
  assert.throws(() => buildToken({ productId: '', deviceName: 'd', accessKey: FAKE_KEY }), /缺少 productId/)
  assert.throws(() => buildToken({ productId: '   ', deviceName: 'd', accessKey: FAKE_KEY }), /缺少 productId/)
  assert.throws(() => buildToken({ deviceName: 'd', accessKey: FAKE_KEY, keyLevel: 'device' }), /缺少 productId/)
  assert.throws(() => buildToken({ productId: PRODUCT_ID, deviceName: 'd', accessKey: FAKE_KEY, keyLevel: 'other' }), /keyLevel 只能是 product 或 device/)
  for (const bad of ['', '   ', 'not-base64-!!', 'abc', 'ab=c', 12345, null, undefined]) {
    let err
    try {
      buildToken({ productId: PRODUCT_ID, deviceName: 'd', accessKey: bad, keyLevel: 'device' })
    } catch (e) {
      err = e
    }
    assert.ok(err instanceof Error, `应拒绝非法 AccessKey: ${String(bad)}`)
    assert.match(err.message, /AccessKey/)
  }
  // 含非法字符的长串：报错不能回显密钥内容
  const badKey = 'SECRETKEY-with-invalid-chars***'
  try {
    buildToken({ productId: PRODUCT_ID, deviceName: 'd', accessKey: badKey, keyLevel: 'device' })
    assert.fail('应抛错')
  } catch (e) {
    assert.ok(!e.message.includes('SECRETKEY'))
    assert.ok(!e.message.includes(badKey))
  }
  assert.throws(() => buildToken({ productId: PRODUCT_ID, accessKey: FAKE_KEY, nowMs: NaN }), /nowMs/)
  assert.throws(() => buildToken({ productId: PRODUCT_ID, accessKey: FAKE_KEY, ttlSec: 0 }), /ttlSec/)
});

/* ===================== OneNetError ===================== */

test('OneNetError: 继承 Error，携带 code/msg/httpStatus', () => {
  const err = new OneNetError('出错了', { code: 10403, msg: 'authPermissionDeny', httpStatus: 200 })
  assert.ok(err instanceof Error)
  assert.ok(err instanceof OneNetError)
  assert.equal(err.name, 'OneNetError')
  assert.equal(err.message, '出错了')
  assert.equal(err.code, 10403)
  assert.equal(err.msg, 'authPermissionDeny')
  assert.equal(err.httpStatus, 200)
  assert.equal(err.retriedWithServerClock, false)
});

/* ===================== OneNetClient 正常请求 ===================== */

test('API_BASE_DEFAULT 为 OneNET Studio 开放接口根地址', () => {
  assert.equal(API_BASE_DEFAULT, 'https://iot-api.heclouds.com')
});

test('queryProperty: GET 正确 URL、Authorization 为注入时钟生成的 token、Content-Type、超时 signal', async () => {
  const data = [
    { identifier: 'pitch', value: 12.5, time: 1700000000000, base_time: 1700000000000 },
    { identifier: 'speed', value: 0, time: 1700000000000 },
  ]
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data, request_id: 'rid-1' }, dateHeader: 'Wed, 26 Dec 2026 13:00:00 GMT' })])
  const client = makeClient(fetchImpl)
  const res = await client.queryProperty()

  assert.equal(fetchImpl.calls.length, 1)
  const call = fetchImpl.calls[0]
  assert.equal(call.url, 'https://iot-api.heclouds.com/thingmodel/query-device-property?product_id=pid123&device_name=dev%20main')
  assert.equal(call.method, 'GET')
  assert.equal(call.body, undefined)
  assert.equal(call.headers.Authorization, GOLDEN_PRODUCT_TOKEN)
  assert.equal(call.headers['Content-Type'], 'application/json')
  assert.ok(call.signal instanceof AbortSignal, '必须带上 AbortSignal.timeout')

  assert.equal(res.ok, true)
  assert.equal(res.code, 0)
  assert.equal(res.msg, 'succ')
  assert.deepEqual(res.data, data)
  assert.deepEqual(res.raw, { code: 0, msg: 'succ', data, request_id: 'rid-1' })
  assert.equal(res.retriedWithServerClock, false)
  assert.equal(res.date, 'Wed, 26 Dec 2026 13:00:00 GMT')
  assert.equal(res.httpStatus, 200)
  assert.equal(client.lastServerDate, 'Wed, 26 Dec 2026 13:00:00 GMT')
  assert.equal(client.lastServerNowMs, Date.parse('Wed, 26 Dec 2026 13:00:00 GMT'))
});

test('queryProperty: 设备名 / 产品 ID 中的特殊字符做 encodeURIComponent', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data: [] } })])
  const client = makeClient(fetchImpl, { productId: 'pid 1/2', deviceName: 'dev/一', keyLevel: 'device' })
  await client.queryProperty()
  assert.equal(
    fetchImpl.calls[0].url,
    'https://iot-api.heclouds.com/thingmodel/query-device-property?product_id=pid%201%2F2&device_name=dev%2F%E4%B8%80',
  )
  // 并使用设备级签名（res 含特殊字符）
  const res = 'products/pid 1/2/devices/dev/一'
  const expectedAuth = `version=2018-10-31&res=${encodeURIComponent(res)}&et=${NOW_ET}&method=sha1&sign=${encodeURIComponent(expectedSign(NOW_ET, res))}`
  assert.equal(fetchImpl.calls[0].headers.Authorization, expectedAuth)
});

test('queryProperty: 设备级客户端 Authorization 用设备级 res', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data: [] } })])
  const client = makeClient(fetchImpl, { keyLevel: 'device' })
  await client.queryProperty()
  assert.equal(fetchImpl.calls[0].headers.Authorization, GOLDEN_DEVICE_TOKEN)
  const p = parseToken(fetchImpl.calls[0].headers.Authorization)
  assert.equal(decodeURIComponent(p.res), 'products/pid123/devices/dev main')
});

test('queryHistory: GET 参数顺序与 App 一致（product_id/device_name/identifier/start_time/end_time），毫秒取整', async () => {
  const list = [
    { time: 1700000002000, value: 1.2 },
    { time: 1700000001000, value: 1.1 },
  ]
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data: { list } } })])
  const client = makeClient(fetchImpl)
  const res = await client.queryHistory({ identifier: 'pitch', startTime: 1700000000000.9, endTime: 1700000005000.2 })

  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'GET')
  assert.equal(
    call.url,
    'https://iot-api.heclouds.com/thingmodel/query-device-property-history?product_id=pid123&device_name=dev%20main&identifier=pitch&start_time=1700000000000&end_time=1700000005000',
  )
  assert.ok(!call.url.includes('limit='), '未传 limit 时不带 limit 参数（与 App 一致）')
  assert.equal(call.headers.Authorization, GOLDEN_PRODUCT_TOKEN)
  assert.deepEqual(res.data, { list })
});

test('queryHistory: 传 limit 时追加 &limit；identifier 编码', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data: { list: [] } } })])
  const client = makeClient(fetchImpl)
  await client.queryHistory({ identifier: 'a b/c', startTime: 1000, endTime: 2000, limit: 10 })
  assert.equal(
    fetchImpl.calls[0].url,
    'https://iot-api.heclouds.com/thingmodel/query-device-property-history?product_id=pid123&device_name=dev%20main&identifier=a%20b%2Fc&start_time=1000&end_time=2000&limit=10',
  )
});

test('queryHistory: 参数非法抛普通 Error（不发请求）', async () => {
  const fetchImpl = makeFetch([makeRes({})])
  const client = makeClient(fetchImpl)
  await assert.rejects(() => client.queryHistory({ identifier: '', startTime: 1, endTime: 2 }), /identifier/)
  await assert.rejects(() => client.queryHistory({ identifier: 'pitch', startTime: '1', endTime: 2 }), /startTime \/ endTime/)
  await assert.rejects(() => client.queryHistory({ identifier: 'pitch', startTime: 5, endTime: 2 }), /endTime 不能小于 startTime/)
  await assert.rejects(() => client.queryHistory({ identifier: 'pitch', startTime: 1, endTime: 2, limit: 0 }), /limit/)
  assert.equal(fetchImpl.calls.length, 0)
});

test('setDesired: POST /thingmodel/set-device-desired-property，body 为 {product_id, device_name, params}', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ' } })])
  const client = makeClient(fetchImpl)
  const res = await client.setDesired({ speed: 0.3, led_on: 1 })

  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url, 'https://iot-api.heclouds.com/thingmodel/set-device-desired-property')
  assert.equal(call.headers.Authorization, GOLDEN_PRODUCT_TOKEN)
  assert.equal(call.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(call.body), { product_id: 'pid123', device_name: 'dev main', params: { speed: 0.3, led_on: 1 } })
  assert.equal(res.ok, true)
  assert.equal(res.code, 0)
});

test('setDesired: 未传 params 时发 {}；非对象参数抛错', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ' } })])
  const client = makeClient(fetchImpl)
  await client.setDesired()
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].body).params, {})
  await assert.rejects(() => client.setDesired([1, 2]), /params 必须是对象/)
  await assert.rejects(() => client.setDesired('x'), /params 必须是对象/)
});

test('callService: POST /thingmodel/call-service，body 为 {product_id, device_name, identifier, params}', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data: { values: '{"speed":0.3}' } } })])
  const client = makeClient(fetchImpl)
  const res = await client.callService('param_get', { values: '{"n":3}' })

  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url, 'https://iot-api.heclouds.com/thingmodel/call-service')
  assert.equal(call.headers.Authorization, GOLDEN_PRODUCT_TOKEN)
  assert.deepEqual(JSON.parse(call.body), {
    product_id: 'pid123',
    device_name: 'dev main',
    identifier: 'param_get',
    params: { values: '{"n":3}' },
  })
  assert.deepEqual(res.data, { values: '{"speed":0.3}' })
  assert.equal(res.ok, true)
  assert.equal(res.accepted, true)
  assert.equal(res.executed, true)
});

test('callService: 外层 code=0 但 data.ok=false 时如实保留 data 并标记 executed:false', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data: { ok: false } } })])
  const client = makeClient(fetchImpl)
  const res = await client.callService('stand')
  assert.equal(res.ok, true, '外层平台受理成功')
  assert.equal(res.accepted, true)
  assert.equal(res.executed, false, '车端明确回 ok:false，必须标记未执行')
  assert.deepEqual(res.data, { ok: false }, '原始 data 必须保留，不能被吞掉')
  assert.equal(res.code, 0)
});

test('callService: data.ok=true / 仅 data.values / 无 data 都视为设备未报失败（executed:true）', async () => {
  const fetchImpl = makeFetch([
    makeRes({ body: { code: 0, msg: 'succ', data: { ok: true } } }),
    makeRes({ body: { code: 0, msg: 'succ', data: { values: '42' } } }),
    makeRes({ body: { code: 0, msg: 'succ' } }),
  ])
  const client = makeClient(fetchImpl)
  const a = await client.callService('stop')
  const b = await client.callService('param_get')
  const c = await client.callService('calibrate', {})
  assert.equal(a.executed, true)
  assert.deepEqual(a.data, { ok: true })
  assert.equal(b.executed, true)
  assert.deepEqual(b.data, { values: '42' })
  assert.equal(c.executed, true)
  assert.equal(c.data, undefined)
  assert.deepEqual(JSON.parse(fetchImpl.calls[2].body), { product_id: 'pid123', device_name: 'dev main', identifier: 'calibrate', params: {} })
});

test('callService: 缺 identifier / 非对象 params 抛普通 Error', async () => {
  const fetchImpl = makeFetch([makeRes({})])
  const client = makeClient(fetchImpl)
  await assert.rejects(() => client.callService(''), /identifier/)
  await assert.rejects(() => client.callService('stop', [1]), /params 必须是对象/)
  assert.equal(fetchImpl.calls.length, 0)
});

test('check(): 返回 queryProperty 结果（一次 GET）', async () => {
  const data = [{ identifier: 'pitch', value: 1 }]
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data } })])
  const client = makeClient(fetchImpl)
  const res = await client.check()
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].method, 'GET')
  assert.match(fetchImpl.calls[0].url, /\/thingmodel\/query-device-property\?/)
  assert.equal(res.ok, true)
  assert.deepEqual(res.data, data)
});

test('自定义 apiBase（本机 http 测试地址）与末尾斜杠被去掉；末尾斜杠 apiBase 不会双斜杠', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data: [] } })])
  const client = makeClient(fetchImpl, { apiBase: 'http://127.0.0.1:18080/', productId: 'p', deviceName: 'd' })
  assert.equal(client.apiBase, 'http://127.0.0.1:18080')
  await client.queryProperty()
  assert.equal(fetchImpl.calls[0].url, 'http://127.0.0.1:18080/thingmodel/query-device-property?product_id=p&device_name=d')
});

test('每次请求重新生成 token：now() 前进后 et 变化', async () => {
  const times = [NOW_MS, NOW_MS + 5000]
  let i = 0
  const fetchImpl = makeFetch([makeRes({ body: { code: 0, msg: 'succ', data: [] } })])
  const client = makeClient(fetchImpl, { now: () => times[Math.min(i++, times.length - 1)] })
  await client.queryProperty()
  await client.queryProperty()
  const et1 = Number(parseToken(fetchImpl.calls[0].headers.Authorization).et)
  const et2 = Number(parseToken(fetchImpl.calls[1].headers.Authorization).et)
  assert.equal(et1, Math.floor(NOW_MS / 1000) + 3600)
  assert.equal(et2, Math.floor((NOW_MS + 5000) / 1000) + 3600)
  assert.equal(et2 - et1, 5)
});

/* ===================== 错误映射 ===================== */

test('业务 code 非 0：request() 返回 ok:false 信封；queryProperty() 抛 OneNetError 且保留 code/msg/httpStatus', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 10403, msg: 'authPermissionDeny', request_id: 'r1' } })])
  const client = makeClient(fetchImpl)

  // 裸 request 不抛，返回 ok:false
  const env = await client.request('GET', '/thingmodel/query-device-property?product_id=pid123&device_name=dev%20main')
  assert.equal(env.ok, false)
  assert.equal(env.code, 10403)
  assert.equal(env.msg, 'authPermissionDeny')
  assert.equal(env.data, undefined)
  assert.deepEqual(env.raw, { code: 10403, msg: 'authPermissionDeny', request_id: 'r1' })

  // 高层方法抛 OneNetError
  let err
  try {
    await client.queryProperty()
  } catch (e) {
    err = e
  }
  assert.ok(err instanceof OneNetError)
  assert.equal(err.code, 10403)
  assert.equal(err.msg, 'authPermissionDeny')
  assert.equal(err.httpStatus, 200)
  assert.equal(err.retriedWithServerClock, false)
  assert.match(err.message, /读取设备属性失败（10403）：authPermissionDeny/)
  assert.ok(!err.message.includes(FAKE_KEY))
});

test('业务 code 非 0（非鉴权码）：setDesired 抛 OneNetError 10415', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 10415, msg: 'service invoke failed' } })])
  const client = makeClient(fetchImpl)
  await assert.rejects(
    () => client.setDesired({ speed: 0 }),
    (err) => {
      assert.ok(err instanceof OneNetError)
      assert.equal(err.code, 10415)
      assert.equal(err.msg, 'service invoke failed')
      assert.equal(err.httpStatus, 200)
      assert.match(err.message, /设置期望值失败（10415）/)
      return true
    },
  )
});

test('HTTP 500：抛 OneNetError，httpStatus=500，code=null，msg 截断响应文本', async () => {
  const fetchImpl = makeFetch([makeRes({ status: 500, body: 'internal server error' })])
  const client = makeClient(fetchImpl)
  let err
  try {
    await client.queryProperty()
  } catch (e) {
    err = e
  }
  assert.ok(err instanceof OneNetError)
  assert.equal(err.httpStatus, 500)
  assert.equal(err.code, null)
  assert.equal(err.msg, 'internal server error')
  assert.match(err.message, /HTTP 500/)
  assertNoKeyLeak(err)
});

test('超时类拒绝（TimeoutError）：映射为 OneNetError，提示超时，httpStatus=null', async () => {
  const timeoutErr = new Error('The operation was aborted due to timeout')
  timeoutErr.name = 'TimeoutError'
  const fetchImpl = makeFetch([timeoutErr])
  const client = makeClient(fetchImpl, { timeoutMs: 1234 })
  let err
  try {
    await client.queryProperty()
  } catch (e) {
    err = e
  }
  assert.ok(err instanceof OneNetError)
  assert.equal(err.code, null)
  assert.equal(err.httpStatus, null)
  assert.equal(err.retriedWithServerClock, false)
  assert.match(err.message, /超时/)
  assert.match(err.message, /1234ms/)
});

test('AbortError 也映射为超时；普通网络错误映射为请求失败', async () => {
  const abortErr = new Error('This operation was aborted')
  abortErr.name = 'AbortError'
  const fetchImpl = makeFetch([abortErr, new TypeError('fetch failed')])
  const client = makeClient(fetchImpl)
  await assert.rejects(() => client.queryProperty(), (err) => err instanceof OneNetError && /超时/.test(err.message))
  await assert.rejects(() => client.queryProperty(), (err) => {
    assert.ok(err instanceof OneNetError)
    assert.equal(err.code, null)
    assert.equal(err.httpStatus, null)
    assert.match(err.message, /OneNET 请求失败：fetch failed/)
    return true
  })
});

test('非法 JSON 响应：抛 OneNetError，不返回空对象', async () => {
  const fetchImpl = makeFetch([makeRes({ status: 200, body: '<html>not json</html>' })])
  const client = makeClient(fetchImpl)
  let err
  try {
    await client.queryProperty()
  } catch (e) {
    err = e
  }
  assert.ok(err instanceof OneNetError)
  assert.equal(err.httpStatus, 200)
  assert.match(err.message, /不是合法 JSON/)
});

test('错误信息不回显 AccessKey：网络错误 / HTTP 错误体 / 平台 msg 里带密钥也会被抹掉', async () => {
  const fetchImpl = makeFetch([
    new Error(`connect failed with key ${FAKE_KEY}`),
    makeRes({ status: 500, body: `echo ${FAKE_KEY}` }),
    makeRes({ body: { code: 99999, msg: `bad key ${FAKE_KEY}` } }),
  ])
  const client = makeClient(fetchImpl)

  let e1
  try {
    await client.queryProperty()
  } catch (e) {
    e1 = e
  }
  assert.ok(e1 instanceof OneNetError)
  assertNoKeyLeak(e1)
  assert.ok(e1.message.includes('***'))

  let e2
  try {
    await client.queryProperty()
  } catch (e) {
    e2 = e
  }
  assert.ok(e2 instanceof OneNetError)
  assert.equal(e2.httpStatus, 500)
  assertNoKeyLeak(e2)

  let e3
  try {
    await client.check()
  } catch (e) {
    e3 = e
  }
  assert.ok(e3 instanceof OneNetError)
  assert.equal(e3.code, 99999)
  assertNoKeyLeak(e3)
  assert.ok(e3.msg.includes('***'))
  assert.ok(!e3.msg.includes(FAKE_KEY))
});

/* ===================== Date 校时重试（r1 补充协议） ===================== */

const SERVER_DATE = 'Wed, 26 Dec 2026 13:00:00 GMT'
const SERVER_MS = Date.parse(SERVER_DATE)
const KMS = 1700000000000 // 本地时钟（与 Date 头差一年）

test('Date 校正重试：首次 HTTP 401 + Date 头 → 用 Date 头重算 token 重试一次并成功', async () => {
  const data = [{ identifier: 'pitch', value: 3.5 }]
  const fetchImpl = makeFetch([
    makeRes({ status: 401, body: 'invalid authorization', dateHeader: SERVER_DATE }),
    makeRes({ status: 200, body: { code: 0, msg: 'succ', data }, dateHeader: SERVER_DATE }),
  ])
  const client = makeClient(fetchImpl, { now: () => KMS })
  const res = await client.queryProperty()

  assert.equal(fetchImpl.calls.length, 2, '鉴权失败后应重试恰好一次')

  // 第一次 token：et 来自本地时钟
  const first = parseToken(fetchImpl.calls[0].headers.Authorization)
  assert.equal(first.et, String(Math.floor(KMS / 1000) + 3600))

  // 第二次 token：et 来自响应 Date 头，sign 必须按该 et 重新计算
  const expectEt = String(Math.floor(SERVER_MS / 1000) + 3600)
  const secondToken = fetchImpl.calls[1].headers.Authorization
  const second = parseToken(secondToken)
  assert.notEqual(first.et, expectEt, '测试前提：本地时钟与 Date 头确实有偏差')
  assert.equal(second.et, expectEt, '第二次 Authorization 的 et 必须来自 Date 头')
  assert.equal(second.res, encodeURIComponent(`products/${PRODUCT_ID}`))
  assert.equal(second.sign, encodeURIComponent(expectedSign(Math.floor(SERVER_MS / 1000) + 3600, `products/${PRODUCT_ID}`)))
  assert.equal(
    secondToken,
    buildToken({ productId: PRODUCT_ID, deviceName: DEVICE_NAME, accessKey: FAKE_KEY, keyLevel: 'product', nowMs: SERVER_MS }),
  )
  assert.notEqual(secondToken, fetchImpl.calls[0].headers.Authorization)

  // 请求内容不变
  assert.equal(fetchImpl.calls[1].url, fetchImpl.calls[0].url)
  assert.equal(fetchImpl.calls[1].method, 'GET')

  // 返回对象标记
  assert.equal(res.ok, true)
  assert.equal(res.retriedWithServerClock, true)
  assert.equal(res.date, SERVER_DATE)
  assert.deepEqual(res.data, data)
  assert.equal(client.lastServerDate, SERVER_DATE)
  assert.equal(client.lastServerNowMs, SERVER_MS)
});

test('Date 校正重试：HTTP 200 + code 10403（Date 头）→ 重试一次后成功，标记 retriedWithServerClock:true', async () => {
  const fetchImpl = makeFetch([
    makeRes({ body: { code: 10403, msg: 'authPermissionDeny' }, dateHeader: SERVER_DATE }),
    makeRes({ body: { code: 0, msg: 'succ', data: [] }, dateHeader: SERVER_DATE }),
  ])
  const client = makeClient(fetchImpl, { now: () => KMS })
  const res = await client.check()

  assert.equal(fetchImpl.calls.length, 2)
  assert.equal(parseToken(fetchImpl.calls[0].headers.Authorization).et, String(Math.floor(KMS / 1000) + 3600))
  assert.equal(parseToken(fetchImpl.calls[1].headers.Authorization).et, String(Math.floor(SERVER_MS / 1000) + 3600))
  assert.equal(res.ok, true)
  assert.equal(res.retriedWithServerClock, true)
  assert.equal(res.date, SERVER_DATE)
});

test('Date 校正重试：code 10401 同样视为鉴权失败并重试一次', async () => {
  const fetchImpl = makeFetch([
    makeRes({ body: { code: 10401, msg: 'token expired' }, dateHeader: SERVER_DATE }),
    makeRes({ body: { code: 0, msg: 'succ', data: [] }, dateHeader: SERVER_DATE }),
  ])
  const client = makeClient(fetchImpl, { now: () => KMS })
  const res = await client.queryProperty()
  assert.equal(fetchImpl.calls.length, 2)
  assert.equal(parseToken(fetchImpl.calls[1].headers.Authorization).et, String(Math.floor(SERVER_MS / 1000) + 3600))
  assert.equal(res.retriedWithServerClock, true)
  assert.equal(res.ok, true)
});

test('Date 校正重试：HTTP 403 + Date 头也重试；header 以普通对象形式提供也能读到', async () => {
  const plain = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { Date: SERVER_DATE },
    text: async () => JSON.stringify(body),
  })
  const fetchImpl = makeFetch([plain(403, { error: 'forbidden' }), plain(200, { code: 0, msg: 'succ', data: [] })])
  const client = makeClient(fetchImpl, { now: () => KMS })
  const res = await client.queryProperty()
  assert.equal(fetchImpl.calls.length, 2)
  assert.equal(parseToken(fetchImpl.calls[1].headers.Authorization).et, String(Math.floor(SERVER_MS / 1000) + 3600))
  assert.equal(res.retriedWithServerClock, true)
});

test('Date 校正重试：第二次仍鉴权失败 → 不无限重试，抛 OneNetError 且标记 retriedWithServerClock:true', async () => {
  const fetchImpl = makeFetch([
    makeRes({ body: { code: 10403, msg: 'authPermissionDeny' }, dateHeader: SERVER_DATE }),
    makeRes({ body: { code: 10403, msg: 'authPermissionDeny' }, dateHeader: SERVER_DATE }),
  ])
  const client = makeClient(fetchImpl, { now: () => KMS })
  let err
  try {
    await client.queryProperty()
  } catch (e) {
    err = e
  }
  assert.equal(fetchImpl.calls.length, 2, '只允许重试一次')
  assert.ok(err instanceof OneNetError)
  assert.equal(err.code, 10403)
  assert.equal(err.msg, 'authPermissionDeny')
  assert.equal(err.httpStatus, 200)
  assert.equal(err.retriedWithServerClock, true)
  assert.equal(err.date, SERVER_DATE)
  assertNoKeyLeak(err)
});

test('Date 校正重试：第二 次 HTTP 401 仍失败 → 抛 OneNetError(httpStatus=401, retried=true)', async () => {
  const fetchImpl = makeFetch([
    makeRes({ status: 401, body: 'invalid authorization', dateHeader: SERVER_DATE }),
    makeRes({ status: 401, body: 'invalid authorization', dateHeader: SERVER_DATE }),
  ])
  const client = makeClient(fetchImpl, { now: () => KMS })
  let err
  try {
    await client.queryProperty()
  } catch (e) {
    err = e
  }
  assert.equal(fetchImpl.calls.length, 2)
  assert.ok(err instanceof OneNetError)
  assert.equal(err.httpStatus, 401)
  assert.equal(err.code, null)
  assert.equal(err.retriedWithServerClock, true)
  assert.match(err.msg, /invalid authorization/)
});

test('Date 校正重试：无 Date 头 → 不重试，直接抛原始鉴权错误', async () => {
  const fetchImpl = makeFetch([makeRes({ status: 401, body: 'invalid authorization' })])
  const client = makeClient(fetchImpl, { now: () => KMS })
  let err
  try {
    await client.check()
  } catch (e) {
    err = e
  }
  assert.equal(fetchImpl.calls.length, 1)
  assert.ok(err instanceof OneNetError)
  assert.equal(err.httpStatus, 401)
  assert.equal(err.retriedWithServerClock, false)
  assert.equal(err.date, null)
  assert.equal(client.lastServerNowMs, null)
});

test('Date 校正重试：Date 头无法解析 → 不重试', async () => {
  const fetchImpl = makeFetch([makeRes({ body: { code: 10403, msg: 'authPermissionDeny' }, dateHeader: 'not-a-date' })])
  const client = makeClient(fetchImpl, { now: () => KMS })
  await assert.rejects(
    () => client.check(),
    (err) => {
      assert.ok(err instanceof OneNetError)
      assert.equal(err.code, 10403)
      assert.equal(err.retriedWithServerClock, false)
      assert.equal(err.date, 'not-a-date')
      return true
    },
  )
  assert.equal(fetchImpl.calls.length, 1)
});

test('非鉴权类失败（10415 / HTTP 500 / 非法 JSON / 超时）不触发校时重试', async () => {
  const fetchImpl = makeFetch([
    makeRes({ body: { code: 10415, msg: 'device offline' }, dateHeader: SERVER_DATE }),
    makeRes({ status: 500, body: 'boom', dateHeader: SERVER_DATE }),
    makeRes({ body: '<html>', dateHeader: SERVER_DATE }),
  ])
  const client = makeClient(fetchImpl, { now: () => KMS })
  await assert.rejects(() => client.queryProperty(), (err) => err instanceof OneNetError && err.code === 10415 && err.retriedWithServerClock === false)
  assert.equal(fetchImpl.calls.length, 1)
  await assert.rejects(() => client.queryProperty(), (err) => err instanceof OneNetError && err.httpStatus === 500 && err.retriedWithServerClock === false)
  assert.equal(fetchImpl.calls.length, 2)
  await assert.rejects(() => client.queryProperty(), (err) => err instanceof OneNetError && /不是合法 JSON/.test(err.message) && err.retriedWithServerClock === false)
  assert.equal(fetchImpl.calls.length, 3)
});

/* ===================== 构造参数校验 / 工具函数 ===================== */

test('OneNetClient 构造校验：缺 productId、非法 keyLevel、非法 AccessKey、非法 apiBase、非法 timeoutMs', () => {
  const base = { productId: PRODUCT_ID, deviceName: DEVICE_NAME, accessKey: FAKE_KEY, fetchImpl: makeFetch([]) }
  assert.throws(() => new OneNetClient({ ...base, productId: '' }), /缺少 productId/)
  assert.throws(() => new OneNetClient({ ...base, keyLevel: 'x' }), /keyLevel 只能是 product 或 device/)
  assert.throws(() => new OneNetClient({ ...base, keyLevel: 'device', deviceName: '' }), /设备级鉴权缺少 deviceName/)
  assert.throws(() => new OneNetClient({ ...base, accessKey: 'bad key' }), /AccessKey 不是合法的 Base64/)
  assert.throws(() => new OneNetClient({ ...base, apiBase: 'ftp://x' }), /apiBase/)
  assert.throws(() => new OneNetClient({ ...base, timeoutMs: 0 }), /timeoutMs/)
  assert.throws(() => new OneNetClient({ ...base, accessKey: undefined }), /AccessKey/)
});

test('request: 非法 method / 非 / 开头路径 抛普通 Error', async () => {
  const fetchImpl = makeFetch([makeRes({})])
  const client = makeClient(fetchImpl)
  await assert.rejects(() => client.request('DELETE', '/x'), /请求方法不支持/)
  await assert.rejects(() => client.request('GET', 'thingmodel/x'), /路径必须以 \/ 开头/)
  assert.equal(fetchImpl.calls.length, 0)
});

test('normalizeApiBase: 允许 https 与本机 http，拒绝非本机 http / 非 http(s) / 用户名密码 / 查询串', () => {
  assert.equal(normalizeApiBase('https://iot-api.heclouds.com/'), 'https://iot-api.heclouds.com')
  assert.equal(normalizeApiBase('https://example.com/api//'), 'https://example.com/api')
  assert.equal(normalizeApiBase('http://localhost:8080'), 'http://localhost:8080')
  assert.equal(normalizeApiBase('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
  assert.equal(normalizeApiBase('http://[::1]:8080'), 'http://[::1]:8080')
  assert.equal(normalizeApiBase('', { allowEmpty: true }), API_BASE_DEFAULT)
  assert.equal(normalizeApiBase(null, { allowEmpty: true }), API_BASE_DEFAULT)
  assert.equal(normalizeApiBase('   ', { allowEmpty: true }), API_BASE_DEFAULT)

  assert.throws(() => normalizeApiBase('http://example.com'), /必须使用 https/)
  assert.throws(() => normalizeApiBase('http://192.168.1.10:8080'), /必须使用 https/)
  assert.throws(() => normalizeApiBase('ftp://example.com'), /只支持 http\(s\)/)
  assert.throws(() => normalizeApiBase('not a url'), /不是合法 URL/)
  assert.throws(() => normalizeApiBase('https://user:pass@example.com'), /不能包含用户名或密码/)
  assert.throws(() => normalizeApiBase('https://example.com?x=1'), /不能带查询参数或锚点/)
  assert.throws(() => normalizeApiBase('https://example.com#frag'), /不能带查询参数或锚点/)
  assert.throws(() => normalizeApiBase(''), /apiBase 不能为空/)
  assert.throws(() => normalizeApiBase(123), /apiBase 必须是字符串/)
});
