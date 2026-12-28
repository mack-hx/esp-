# 0.47 网页控制台（OneNET × 平衡机器狗 × SmartPi 语音模块）

零依赖 Node ≥22 本地服务 + 单页网页，位于 `0.47/web/`，不修改 `0.47/main_car`、`0.47/app`、`0.47/k230`。
真实设备动作（烧录串口、真机运动）都要求显式确认并留日志；没有凭据或设备时在 mock 模式可走通界面，并如实标注模式。

> **最新方向（用户 21:24 修订，r1 21:26 转达）**：语音模块代码改用 **智能公元 SmartPi（https://smartpi.cn/#/）** 现成平台配置生成；
> 不再自研语音编译器/大模型语音链路。原自研生成器（`voice/templates/esp32s3-park`、`voice/targets/su03t` 等）**已废弃，仅保留占位与历史对比**，
> 页面与文档不得再把它当交付方案。语音主流程见下「SmartPi 语音链路」。

> **2026-12-27 用户主题更正**：智能公元是网页平台名，“智能公园”是用户打错字；产品是**平衡机器狗**。平台里的产品、命令词、回复语、语音词已按机器狗主题保存并回读，见 [真实配置记录](./evidence/smartpi_robotdog_actual_config.md)。网页默认配置同步为 `robotDogDefaults()`（9 条纯离线问答，不控车）。内部字段 `parkName`、旧目标 id `esp32s3-park`、主控侧 C 头文件名 `park_voice_uart.h` 保留为兼容标识，不代表产品主题。

## 启动

```bash
cd /Volumes/Moving/work/01_code/03_Personal/ESP32/esp_balance_rob/0.47/web
node server.mjs                 # 默认 http://127.0.0.1:8787
PORT=8787 node server.mjs       # 指定端口（r1 验收可用 8765/8787）
npm test                        # = node --test test/*.test.mjs
```

- 仅回环监听：`HOST` 只接受 `127.0.0.1 / localhost / ::1`，其他值拒绝启动；同时校验对端 socket 为回环、Host 白名单（防 DNS rebinding）；写请求必须 `application/json`。
- 运行期私密目录 `.local/`（OneNET 配置 `onenet.json` 0600、`smartpi-firmware.json` 0600、zip 缓存、烧录日志）；生成物 `generated/`。两者均已 gitignore。
- OneNET 真实凭据只保存在 `.local/` 或 `ONENET_*` 环境变量，当前状态接口/页面不回显；SmartPi 导出包不含 Wi-Fi/OneNET 凭据。**注意**：已废弃的旧自研生成器若被调用，会把 Wi-Fi/OneNET 配置明文写进 `generated/park-*/firmware/src/park_config.h`（其产物目录视为私密，不要外传/提交），因此请只使用 SmartPi 面板。

## 语音主线：SmartPi（网页填表 → 导出填写清单/协议 → 官方平台生成固件 → 下载登记 → 烧录指引）

已实现（`voice/smartpi.mjs` + `server.mjs` + `public/`）：

1. 「语音模块」页顶部 SmartPi 面板：选择目标模组（默认 CI-03T；可选 SU-03T/CI-96Z/JX-A7T/其他。用户已确认实物为 **CI-03T**）、产品名称（默认平衡机器狗）、唤醒词、串口波特率、命令词/回复语/动作预留（复用左侧表单，初始值来自真实回读的 9 条机器狗问答）。
2. **生成填写清单预览** `POST /api/smartpi/plan`：纯函数生成每条命令的 UART 帧 `AA 55 <id> <cs> 55 AA`（`cs` = 前 5 字节异或后再异或 `0x5A`）、平台逐步填写参数；只把 `parkName/wakeWord/commands/hardware.voiceUart` 发给服务端，不带 WiFi/OneNET 凭据。
3. **导出配置包（ZIP 下载）** `POST /api/smartpi/export` → 写入 `generated/smartpi-<UTC时间>-<4位随机>/`：
   - `SMARTPI_SETUP.md`：智能公元平台登录→创建产品→选模组/离线方案→唤醒词/命令词→添加 UART 串口输出（逐条 hex）→配置检查→发布版本→下载固件的中文步骤，填入具体值；
   - `commands.csv`：命令词、回复语、hex 帧、波特率、动作预留；`smartpi_plan.json`：机器可读计划；`manifest.json`：文件 SHA-256 清单；
   - `park_voice_uart.h`：**主控侧接收头文件**（枚举命令 id、`park_voice_checksum`、`park_voice_parse`），不是语音模组固件；
   - `FLASH_WIRING_TODO.md`：接线/烧录待实测记录表。
   - `GET /api/smartpi/artifacts` 列出本机配置包；`GET /api/smartpi/artifacts/<id>/download` 现打包（`/usr/bin/zip`，不缓存）；目录/ID 严格正则，不接受路径穿越。
4. **官方固件登记** `POST /api/smartpi/firmware/register {path}`：用户在 smartpi.cn 生成并下载固件包后填本机路径 → 服务端只读该文件计算 `size/sha256`，记入 `.local/smartpi-firmware.json`（只存文件名/大小/哈希/时间，不复制文件、不上传云端），状态 `registered-not-flashed`。仅接受普通固件/固件包扩展名（bin/hex/zip/uf2/img/fw/pack/rar/7z/elf），拒绝隐藏路径、本服务 `.local/` 目录与符号链接指向的受限位置。
5. **烧录**：网页不自动执行未知厂商烧录工具。真实烧录按官方固件包说明（工具/接线/波特率/是否需专用下载器）并由用户或 r5 操作；现有 PlatformIO 烧录守卫只服务废弃的旧模板，与本流程无关。页面显式说明「登记 ≠ 已烧录」。

**未验证/缺信息（如实）**：本机未接语音模块；平台已实测的是文字配置保存、配置检查通过与导出回读，**未发布版本、未下载/烧录固件、未试听**。所选模组是否开放自定义 UART 十六进制输出、固件包格式与烧录工具均未实测。当前真实平台配置为纯离线问答、没有 UART 输出；`AA 55 <id> <cs> 55 AA` 是本地适配层为后续控车预留的自定义假设，须在平台每条命令的串口输出里实测，`park_voice_uart.h` 不是语音模组固件。

### 旧自研生成器（已废弃，仅占位）

- `voice/index.mjs`、`voice/schema.mjs`、`voice/render.mjs`、`voice/templates/esp32s3-park`、`voice/targets/{esp32s3-park,su03t}.mjs` 仍保留以维持旧单元测试，但页面已用醒目卡片标注「已废弃，仅保留占位/历史对比」。其中 `defaultConfig()` 仍是旧“星语公园”回归夹具，仅供 `voice.test.mjs` 使用；`/api/voice/defaults` 与网页已改为 `robotDogDefaults()`，两者不混淆。
- 旧模板 `esp32s3-park` 从未在本机编译通过（PlatformIO ESP32-S3 工具链下载在 21:33 主动中止，缓存已清），状态仍为 `config-only`；烧录守卫会拒绝。**不得对用户宣称旧自研生成器可用或已烧录。**

## OneNET 接入（真机/模拟）与协议要点

- `lib/onenet.mjs`：产品级/设备级 AccessKey 的 HMAC-SHA1 Token；鉴权类失败按响应 `Date` 头校时重试一次（`retriedWithServerClock`）；错误文本脱敏。
- 服务应答：外层 `code===0` 且 `data.ok!==false` 才 `executed:true`；`param_get`/`trim_get` 的 `data.values` 是**字符串里套 JSON**，逐层解析（`encodedLayers`）；`param_set` 入参需 `{values: JSON.stringify(obj)}` 字符串（字符串拼接/编码由前端按该结构提交，服务端用 `normalizeServiceParams` 规整）。
- 写属性/服务后自动回读属性，UI 把 `executed:false` 或回读不一致记为告警：**平台受理 ≠ 车已执行**。手机 App 连上小车 BLE 后车端忽略全部云端下行（r1 审查 R1-F1），演示前须断开手机蓝牙；r5/用户操作串口时网页不占串口。
- 运动控制只用离散档位 `SPEED_LEVELS = 0, ±0.2, ±0.4, ±0.6, ±0.8, ±1.2, ±1.4, ±1.6, ±1.8`（R1-F4）；按住按钮期间发送档位，`pointerup/pointercancel/pointerleave/blur/visibilitychange` 必发 `speed:0`（R1-F3）；另有「停止(0)」与急停服务 `stop` 两个二次确认按钮；加载时不发任何写/运动指令。
- 未配置凭据默认 mock；可 `?mode=mock` 强制模拟；模拟可切换「手机蓝牙直控」验证 F1 判读。

## 主要 API 摘要

| 方法 路径 | 作用 |
| --- | --- |
| `GET /` `/app.js` `/style.css` | 单页控制台（无外部 CDN、无框架构建） |
| `GET /api/status` | 默认模式、脱敏配置状态、目标清单、mock 状态 |
| `POST/DELETE /api/config` | 保存/清除 OneNET 配置（不回显密钥） |
| `GET /api/onenet/property` | 读取小车当前属性（回读）；`?mode=mock` 可切模拟 |
| `POST /api/onenet/desired`、`/api/onenet/service` | 写期望属性/调服务（二次确认、白名单、写后回读） |
| `POST /api/mock/ble`、`/api/mock/reset` | 模拟手机蓝牙占用/重置模拟车 |
| `GET /api/smartpi/meta`、`POST /api/smartpi/plan`、`POST /api/smartpi/export`、`GET /api/smartpi/artifacts`、`GET /api/smartpi/artifacts/<id>/download`、`POST /api/smartpi/firmware/register` | **SmartPi 主线**：元信息/预览/导出/列表/下载/固件登记 |
| `GET /api/voice/*`、`POST /api/voice/*`、`POST /api/flash/start`、`GET /api/flash/ports`、`GET /api/flash/job/<id>` | 旧自研模板（已废弃占位） |

## 测试与实测证据

- `npm test`（Node v22.16.0）：**108/108 pass**（`onenet 42` + `config-store 18` + `voice 20`（旧占位） + `server 10` + `smartpi 9` + `hardening 6` + `robotdog 3`（主题更正/9 条回读对齐/无凭据无旧主题））。
- `test/robotdog.test.mjs`：验证 `robotDogDefaults()` 9 条问答、动作全部 `none`、通过配置校验、无旧主题、SmartPi 计划不泄漏 WiFi/AccessKey 且仍为 9 条（帧测试沿用适配层假设协议，实测边界见第 6 节）。
- `test/smartpi.test.mjs`：帧校验与 id 1..254 边界、凭据不泄漏、非法输入拒绝、导出文件集/哈希/重复不覆盖/非法不落盘、**生成头文件经 `cc -std=c99 -Wall -Wextra -Werror` 编译并跑通帧解析**。
- 本地服务 smoke（2026-12-26 21:41，`PORT=8798 node server.mjs`，mock）：`/` 含 SmartPi 卡片与「已废弃」标注；`/api/smartpi/meta` ok；`/api/smartpi/plan` 返回 5 条命令、`AA 55 01 5B 55 AA`；`/api/smartpi/export` 生成 `smartpi-20261226-134150-9730` 并成功 ZIP 下载（6 个文件，6293 B）；`/api/smartpi/firmware/register` 对临时假固件返回 `registered-not-flashed` 与 64 位 SHA-256，对不存在文件返回 404 `FIRMWARE_NOT_FOUND`；缺命令返回 422；非法下载 id 400。smoke 的假固件登记记录已从 `.local/` 清除，未留在用户数据里。
- **真实平台（2026-12-27）**：产品改名“平衡机器狗”，导入 9 条 Dog* 行为与 6 项语音词，保存/导出回读/配置检查通过，证据见 [smartpi_robotdog_actual_config.md](./evidence/smartpi_robotdog_actual_config.md) 与 `evidence/smartpi_screenshots/09_*`、`10_*`。这是配置阶段证据，不是固件生成或烧录证据。
- 未执行：真实 OneNET 云端读写（无用户凭据/未接车）、真实手机 BLE、任何真实语音模块烧录/发布下载/试听。旧自研模板曾启动 PlatformIO 编译但工具链未下载完已中止，不属于本流程。

## 待用户/r5 确认清单

1. 真实语音模块型号、实物引脚丝印、供电与电平（3.3V TTL?）、是否支持平台自定义 UART hex 输出；若型号不在列表中请告知。
2. 智能公元账号（由用户自行登录；本服务不代登录）、平台当前固件包形态与烧录工具/串口参数；有实际下载物后可用网页登记并交 r5 真实烧录验证。
3. 真实 OneNET 产品/设备凭据由用户在页面「OneNET 配置」或环境变量填写；手机 App 演示前断开 BLE。
4. 语音模块 TX→主控 RX、GND 共地与主控侧引脚（当前仅保存 ESP32 侧假设 rx=18/tx=17，不代表语音模组引脚）。
