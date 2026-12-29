# ESP32-S3 智能公园语音桥接终端（生成产物 · firmware/）

本目录是 `0.49/web/voice` 根据网页配置生成的完整 PlatformIO 工程。它把 ESP32-S3 当作**通用桥接终端**：
串口读语音识别模块的命令号 → DFPlayer Mini 播报 → 必要时 HTTPS 调 OneNET 物模型控制小车。

> 真实语音底板型号、识别模块串口协议与接线**未知**。下面带「假定/待实测」标记的内容都尚未在真实硬件上验证。

## 文件

| 文件 | 作用 |
|---|---|
| `platformio.ini` | ESP32-S3 DevKitC-1 + Arduino 框架，`espressif32@6.5.0`，无第三方库依赖 |
| `src/park_config.h` | 由配置生成的常量、提示音表、命令表（**含 WiFi 密码与 OneNET AccessKey 明文，勿外传**） |
| `src/main.cpp` | 串口行解析、命令分发、WiFi 保活、启动日志 |
| `src/dfplayer.h/.cpp` | DFPlayer Mini 最小单向驱动（0x06 音量、0x0F 播曲目） |
| `src/onenet_http.h/.cpp` | OneNET 产品级 Token 计算 + HTTPS POST（`WiFiClientSecure` + `HTTPClient` + mbedtls） |

## 构建与烧录

```sh
pio run -d .                    # 仅编译
pio run -d . --target upload    # 烧录到 /dev/cu.usbmodem*（由用户/烧录适配层确认后执行）
pio device monitor -b 115200    # 看 Serial0 日志
```

- 串口 115200，启动后应看到 `PARK READY park=<公园名> commands=<n>`。
- 生成器本身不烧录，也不占用任何串口。

## 引脚假定（待实测）

| 功能 | 配置项 | 默认 | 说明 |
|---|---|---:|---|
| 日志 Serial0 | — | USB 口 | `Serial.begin(115200)` |
| 语音模块 RX | `hardware.voiceUart.rxPin` | GPIO18 | ESP32 的 RX ← 识别模块 TX |
| 语音模块 TX | `hardware.voiceUart.txPin` | GPIO17 | ESP32 的 TX → 识别模块 RX（本固件不向模块发指令，可只保留 RX 地线共地） |
| DFPlayer TX | `hardware.mp3.txPin` | GPIO5 | ESP32 的 TX → DFPlayer RX（建议串 1 kΩ），9600 8N1，仅发送 |

- 板型按通用 `esp32-s3-devkitc-1`（ESP32-S3-WROOM-1）。引脚 19/20 是原生 USB（USB-Serial-JTAG 默认占用），0/3/45/46 是 strapping，生成器已禁止选择。
- 注意 GPIO19/20 与 Board 的 `ARDUINO_USB_MODE` 有关：如果底板的串口日志走原生 USB 而非 CH343/CP2102，Serial0 日志可能看不到，需要另接串口或改用 CDC。**待实测**。
- 若语音模块是 3.3V TTL 可直接连；5V TTL 模块需电平转换。DFPlayer 建议 4–5V 独立供电并与 ESP32 共地。

## 语音输入协议（显式假定 · 待实测）

识别模块在命中命令时向 UART（`baud`，8N1）输出 ASCII 文本行：

```
CMD:<id>\n
```

- 容忍 `\r\n`、首尾空格/制表符；可带 `,<score>` 后缀（如 `CMD:4,0.93`，只校验格式、不使用）。
- `<id>` 为 1..255 的十进制整数，对应 `park_config.h` 的 `PARK_COMMANDS`。
- 超过 64 字节的行整行丢弃并打印 `[VOICE] warn:`；未知命令号打印 `warn: 未知命令号`；格式错误打印 `warn: 无法解析的行`，均不崩溃。
- 真实语音模块（如厂商离线识别芯片）通常输出的是自定义十六进制串口码，而不是 `CMD:<id>` 文本行。若你的模块不是这样，需要修改厂商平台输出配置，或改 `main.cpp` 的 `parseVoiceLine()`。**这是本产物最大的未验证点。**

## 播报（DFPlayer Mini · 待实测）

- SD 卡（FAT32）根目录建 `mp3/`，曲目 N 放 `mp3/NNNN.mp3`（四位补零，如 `mp3/0001.mp3`），详见产物根目录 `prompts.md`。
- 帧格式：`7E FF 06 CMD 00 00 HI LO CS EF`，`CS = (0 - (FF+06+CMD+00+00+HI+LO)) & 0xFF`。
  - 设置音量：`CMD=0x06`，参数 = 音量 0..30。
  - 播放指定曲目：`CMD=0x0F`，参数 = 曲目号 1..2999。
- 只发送不读回执；模块未接或 SD 卡缺失时只会"没声音"，固件不阻塞。开机延迟 300 ms 后设置音量并播放 `bootTrack`（0 表示不播）。

## OneNET 动作

| 配置的 action | HTTP 请求 |
|---|---|
| `none` | 只播报回复，不联网 |
| `onenet_service` `{identifier}` | `POST https://iot-api.heclouds.com/thingmodel/call-service`，body `{"product_id":"…","device_name":"…","identifier":"stop|stand|calibrate","params":{}}` |
| `onenet_desired` `{property,value}` | `POST https://iot-api.heclouds.com/thingmodel/set-device-desired-property`，body `{"product_id":"…","device_name":"…","params":{"speed":0.2}}` |

- 属性取值：`speed` ∈ {0, ±0.2, ±0.4, ±0.6, ±0.8, ±1.2, ±1.4, ±1.6, ±1.8}（0 停，正负为前/后，±1.2 以上为原地转向档，见 `0.49/app/utils/control.js`）；`led_on` / `magnet_on` ∈ {0,1}；`led_color` 为 0..16777215 的 24 位整数（`0xRRGGBB`）。
- Authorization 为产品级 Token，每次请求时现算：`et = 当前 Unix 秒 + 3600`；`res = products/<productId>`；
  `sign = base64(HMAC-SHA1(base64decode(productAccessKey), "<et>\nsha1\n<res>\n2018-10-31"))`；
  `token = version=2018-10-31&res=<urlencoded>&et=<et>&method=sha1&sign=<urlencoded>`（`+` `/` `=` 均做百分号编码）。
- `productId` / `deviceName` / `productAccessKey` 任一为空：固件照常编译运行，联网动作不发送，打印 `[NET] OneNET 未配置，跳过联网动作`。
- 时间未同步（Unix 秒 < 1700000000）：跳过联网动作并打印 `NTP 时间未同步`，不发送无效 `et`。
- WiFi 未连接：跳过联网动作并打印 `WiFi 未连接`。
- 联网动作在独立 FreeRTOS 任务（12 KB 栈）中执行，`loop()` 继续读语音串口；同一时刻只执行一个请求，忙时打印 `上一个联网动作仍在执行，忽略本次动作`。
- 每次请求后打印 `[NET] … ok|失败|跳过 http=<状态码> body=<响应前 160 字节>`。

## 已知限制

- **TLS**：`WiFiClientSecure::setInsecure()`，不校验证书链和主机名，存在中间人风险；当前仅为演示/联调。量产应改用 `setCACert()` 根证书或 `setPubKey()`。
- **Token**：只实现产品级 AccessKey；设备级 AccessKey（`products/<pid>/devices/<dev>`）未实现。
- **OneNET 参数格式**：按 `0.49/docs/onenet_mqtt_guide.md` 与 `0.49/app/common/onenet.js` 的约定构造；`devices/<dev>/desired` 的返回码、`id` 字段、属性期望值下发时延需真机验证（待实测）。
- **随机性**：无队列/重试；请求失败只记日志，不补发。语音回复固定为配置的文本/曲目。
- **凭证**：`src/park_config.h` 含 WiFi 密码与 AccessKey 明文（编译进固件可被读出），生成目录请勿提交或公开分享。

## 待实测清单

- [ ] 真实语音识别模块能否输出 `CMD:<id>` 行协议（或需改 `parseVoiceLine`）
- [ ] UART 电平/波特率/引脚与底板是否一致
- [ ] DFPlayer 接线、供电、SD 卡 `mp3/NNNN.mp3` 命名与播报
- [ ] WiFi 连接、NTP 对时、OneNET 签名是否被服务端接受（返回 code 200 且业务 code 0）
- [ ] 小车端期望属性/服务回调与运动安全（首测建议架空车轮）
