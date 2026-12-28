# 0.2/app

ESP32-S3R8N8 平衡轮腿机械狗 **配套 App**（uni-app 项目，H5 为主）。

## 技术栈

- **uni-app**（Vue3 + JS，主打 H5 发行）
- **通信**: OneNet 开放接口 (HTTPS) + 物模型
  - 查询属性 / 下发期望值 / 服务调用 → `https://iot-api.heclouds.com`
  - ESP32 侧走 MQTT 订阅 `$sys/.../thing/...`
- **无需 broker**: 平台自带物模型和鉴权

## 目录结构

```
0.2/app/
├── App.vue                 # 根组件: 启动时恢复配置 + 自动连通性检查
├── main.js                 # Vue3 入口
├── manifest.json           # uni-app 清单
├── pages.json              # 路由 + tabBar
├── common/
│   ├── config.js           # 本地连接配置 (productId / deviceName / AccessKey)
│   ├── onenet.js           # OneNet 开放接口封装 (token / 查属性 / 下发 / 服务调用)
│   ├── oneapi.js           # 连接状态机 (ensureReady / markError / 统一错误出口)
│   └── paramDef.js         # 参数表定义 (镜像 user/param/param.c)
├── utils/
│   └── control.js          # 移动/起立/急停/配平指令封装
├── pages/
│   ├── connect/connect.vue # 连接页 (填配置 + 验证)
│   ├── control/control.vue # 遥控页 (前后 + 急停/起立/配平 + 灯/电磁铁/舵机)
│   ├── params/params.vue   # 参数页 (拉取/保存参数)
│   └── status/status.vue   # 状态页 (实时属性 + 去调参入口)
└── dev/
    └── onenet_proxy.js     # 本地开发用代理 (跨域时用)
```

物模型表格、MQTT topic 与报文格式见 `../docs/onenet_mqtt_guide.md`。

## 通信方式

| 动作 | 走哪个接口 | 说明 |
|---|---|---|
| 读设备状态 | `GET /thingmodel/query-device-property` | 状态页轮询 |
| 下发移动指令 | `POST /thingmodel/set-device-desired-property` | 期望值 `speed` (-1 ~ 1) |
| 起立/急停/配平 | `POST /thingmodel/call-service` | `stand` / `stop` / `calibrate` |
| 读参数 | 服务调用 `param_get` | 返回 JSON 字符串 |
| 写参数 | 服务调用 `param_set` + `param_save` | 写完要再调 `param_save` 才落盘 |

手机在「设备连接」里填写产品 ID、产品 AccessKey 和设备名，点「验证配置」。手机用产品密钥生成有效期一小时的 HTTP 签名，密钥保存在本机应用存储中，勿在共用手机上填写。留空时沿用旧版设备级签名，若提示 10403，请核对产品密钥。主车和副车的设备 AccessKey 仅用于各车 MQTT 配置及旧版鉴权，不能用产品密钥代替。

详见 `onet_物模型.md` 和 `../docs/物模型待补清单.md`。

## 开发运行

### H5

```bash
cd 0.48/app
npm install
npm run dev:h5          # http://127.0.0.1:8080 ；已监听 0.0.0.0，手机同一 Wi-Fi 用电脑局域网 IP:8080
npm run build:h5        # 产物 dist/build/h5/
```

H5 仅供界面/OneNET 路径预览：浏览器没有 BLE，扫描/蓝牙连接只在 App 端可用。
开发依赖统一锁定 `3.0.0-4030620241128001`，脚本内 `UNI_INPUT_DIR=.` 适配 HBuilderX 根目录工程布局。

### 手机真机调试

```bash
cd 0.48/app
scripts/phone-debug.sh status            # 手机、App 进程、前台页面、息屏状态
scripts/phone-debug.sh logs              # 已装 release App 的 logcat（过滤图形噪声）→ 07_AI生成文件/ESP32平衡车/
scripts/phone-debug.sh relaunch          # 用 LAUNCHER intent 重启已装 App
scripts/phone-debug.sh run "$SERIAL" 180   # HBuilderX CLI 真机运行 debug 基座，采集 JS 日志
scripts/phone-debug.sh logcat "$SERIAL" 30 # HBuilderX CLI logcat app-android，采集基座运行时日志
scripts/phone-debug.sh h5 --dev          # 等价 npm run dev:h5
```

手机浏览器预览 H5 可用 `adb reverse tcp:8080 tcp:8080` 后访问 `http://127.0.0.1:8080`（21:44 vivo 浏览器实测可渲染；手机与电脑不同网段时走 Wi-Fi IP 不通）。
真机 BLE 连接期间车端会忽略 OneNET 下行，BLE 测试前后需告知 r1/r5 并主动断开。详见 `../docs/app_debug_handoff.md`。
BLE 测试步骤、日志标记与收尾清单见 `docs/ble_debug_runbook.md`；H5 六路由无头渲染冒烟报告见 `07_AI生成文件/ESP32平衡车/r3_h5_route_smoke.md`。
`run` 已实测可经 HBuilderX 标准调试基座（`io.dcloud.HBuilder`）实时输出带行号的 JS 日志；release APK 的 logcat 看不到 JS 日志。注意基座与正式版 `uni.app.UNI2A7CBA0` 的本地存储相互独立：基座首次运行显示「配置错误」是它自己保存的旧 AccessKey 被平台拒绝，需在基座连接页重新填入当前有效配置；正式版不受影响（切回后仍「已就绪」）。

### 多端发行

**HBuilderX** → 文件 → 导入 → 从本地目录导入 `0.48/app` → 发行菜单选目标平台。

## 当前状态 (2026-10-21)

✅ 已完成: 4 个页面 + OneNet 开放接口封装 + 参数表镜像 + 与 ESP32 固件全链路联调通过
- 移动指令 (前进/后退/松开)、起立/急停/配平、参数读写、状态实时显示
- 灯 / 电磁铁 / 舵机角度下发与状态回显
- 刷新页面自动重连 (配置存 localStorage)

⏳ 待补: 平台物模型里 `param_set` 的输出参数还是空的 (设备端已适配, 平台补上 `ok` 后改一行即可)

## 版本

- App 版本: 0.48.0 (跟 ESP32 固件版本号对齐)
- 参数表版本: 与 `0.48/main_car/user/param/param.c` 的 `PARAM_DATA_VERSION` 一致 (当前 **46**)
