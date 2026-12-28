import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const load = (name, patch = s => s) => import('data:text/javascript;base64,' +
  Buffer.from(patch(readFileSync(new URL(name, import.meta.url), 'utf8'))).toString('base64'))
let state, notify, mode, attempts, closes, writes, cloud
const id = 'test'
const uuid = n => '0000FFE' + n + '-0000-1000-8000-00805F9B34FB'
const drop = () => state({ deviceId: id, connected: false })
globalThis.uni = {
  openBluetoothAdapter: o => o.success(),
  stopBluetoothDevicesDiscovery: o => o.success(),
  onBLEConnectionStateChange: f => { state = f },
  onBLECharacteristicValueChange: f => { notify = f },
  createBLEConnection(o) {
    attempts++
    if (mode === 'create' && attempts === 1) o.fail({ errCode: 10003 })
    else o.success()
  },
  getBLEDeviceServices(o) {
    if (mode === 'discovery' && attempts === 1) o.fail({ errCode: 10006 })
    else o.success({ services: [{ uuid: uuid(0) }] })
  },
  getBLEDeviceCharacteristics: o => o.success({ characteristics: mode === 'missing' ? [] : [{ uuid: uuid(1) }] }),
  notifyBLECharacteristicValueChange(o) {
    if (mode === 'drop') drop()
    else if (mode !== 'silent') notify({ deviceId: id, characteristicId: uuid(1), value: Buffer.from('P:1.0') })
    o.success()
  },
  closeBLEConnection: o => { closes++; o.success() },
  writeBLECharacteristicValue: o => { writes.push(Buffer.from(o.value).toString()); o.success() },
  setStorageSync() {}, getStorageSync() {}
}
const ble = await load('../common/ble.js', s => s.replace('setTimeout(r, ms)', 'setTimeout(r, 1)'))
for (mode of ['create', 'discovery', 'drop', 'missing', 'silent']) {
  attempts = closes = 0
  const conn = ble.connect('main', id)
  if (['create','discovery'].includes(mode)) {
    await conn
    assert(ble.isConnected('main'))
    await ble.disconnect('main')
  } else await assert.rejects(conn)
  assert(!ble.isConnected('main'))
  assert.equal(attempts, 2)
  assert.equal(closes, 2)
}
mode = 'ok'
await ble.connect('main', id)
writes = []; cloud = []
const queued = ble.send('main', 'M:0.8')
drop()
await assert.rejects(queued)
await ble.connect('main', id)
assert.deepEqual(writes, [])
globalThis.mock = { ble, setDesiredProperty: p => cloud.push(p.speed), oneApi: { getState: () => ({state:'ready'}) } }
const { controller } = await load('../utils/control.js', s => 'const {ble, setDesiredProperty, oneApi} = globalThis.mock\n' + s.replace(/^import .*$/gm, ''))
controller.startMove('forward', 60)
await new Promise(r => setTimeout(r, 10))
drop()
await new Promise(r => setTimeout(r, 260))
assert.equal(controller.timer, null)
assert.deepEqual(writes, ['M:0.6'])
assert.deepEqual(cloud, [0])
console.log('BLE session and movement checks passed')
