# 0.47 K230 视觉模块：现状盘点与集成边界（r7）

## 1. 盘点结论（只读）

- 0.47 的目录含 `main_car/`、`sub_car/`、`app/`、`web/`、`docs/`、`evidence/`、`test/`；本轮开工时**没有** `k230/` 目录、没有 K230 代码、构建脚本或烧录脚本（现 `0.47/k230/` 全部为 r7 本次新增，`git status --porcelain -- 0.47/k230` 显示为未跟踪目录 `?? 0.47/k230/`）。
- ESP32 主车 0.47/main_car 的 `.c/.h/.cpp/.ino` 中未检索到 `uart_driver_install`、`UART1`、`k230`、`k230_link`、`Serial1`（grep 无命中，2026-12-26 21:40 复核）。因此 K230 → ESP32 的数据链路目前只有协议与 ESP32 侧参考解析库，**尚未接入主车**。
- `.workbuddy-ai/rules/peripheral-config.md` 第 7 节只规定 ESP32 侧 UART1 = GPIO38(TX)/GPIO47(RX)、115200 8N1；仓库资料没有 K230 侧引脚、屏幕驱动、CSI 口定义。规则中主车 UART2（GPIO39/40, 9600）接 CI-03T 语音模块，与 K230 串口无关；K230 不参与 r4 的网页→语音模块代码生成/烧录流程。
- 本机：`ls /Volumes` 仅 `Macintosh HD / Moving / Recovery`（无 `CanMV`/`K230`）；`ls /dev/cu.*` 仅蓝牙/调试口与两手机（`cu.OneOdioA10`、`cu.vivoTWSAir3Pro` 等），无 K230 相关设备；`which k230-flash k230_flash_cli` 无结果。**无法进行任何 K230 实机编译、运行或烧录验证。**

## 2. 公开资料核查

见 `docs/canmv_api_facts.md`（2026-12-26，逐条附来源 URL）。用于实现的关键事实：
- 采集：`from media.sensor import Sensor`；`sensor.reset()` → `set_framesize` → `set_pixformat` → `run()` → `snapshot()`；`img.find_qrcodes()` → `code.payload()`。
- 串口：`from machine import UART, FPIOA`；先 `fpioa.set_function(pin, FPIOA.UARTx_TXD/RXD)` 再 `UART(...)`；只能轮询 `any()/read()`（无接收中断）；UART 编号/引脚因板而异 (UART1=GPIO3/4, UART2=GPIO11/12 on 庐山派, 但未实机确认)，电平需查 IO 域。
- 显示：`Display.init(Display.ST7701/LT9611/VIRT, ..., to_ide=True)` 须在 `MediaManager.init()` 前；收尾顺序 `sensor.stop()` → `Display.deinit()` → `MediaManager.deinit()`。无屏可不初始化显示。
- 部署：CanMV 固件跑 MicroPython，`/sdcard/main.py` 开机自启；自 V0.5 起虚拟 U 盘名 `CanMV`（macOS 是否自动挂载未证实）；整镜像烧录用 `K230BurningTool`/`k230_flash`/`k230_flash_py`（K210 的 `kflash` 不适用）。K230 与 K230D 固件不可混用。

## 3. 本轮实现与设计取舍

- 代码全部在 `0.47/k230/`：`app/`（设备端 MicroPython 源码，避开 CPython 专属特性：无 f-string、无 dataclass、纯函数 + 单类）、`esp32_ref/`（ESP32 侧参考 C）、`tools/`（主机打包/部署/仿真）、`tests/`、`docs/`、`PROTOCOL.md`。
- 默认安全：`board_profiles.py` 的 `generic-canmv-k230` 的 `tx_pin/rx_pin` 为 null → 不初始化 UART（`uart:"no-pins"`），不猜引脚；显示初始化失败自动降级无屏；摄像头/UART 任一失败只记录状态并入 HELLO，不崩溃；所有 TX 帧进 `tx_log` 供 IDE 终端查看。
- 协议：ASCII 行 `KV1|seq|TYPE|json|crc16\n`，CRC-16/CCITT-FALSE；SHA/JSON 无依赖；长度上限 512 字节；非法行计数不断流。详见 `PROTOCOL.md`。
- 与 r2/r5 的边界：`esp32_ref/k230_link.{h,c}` 是独立参考实现，未改 main_car；ESP32 侧如何接收、是否上 OneNET 由 r2/r5/r4 决定。K230 不进 OneNET、不接语音模块。

## 4. 验收路径（实机到货后）

1. 查板型/固件版本 → 填 `park_config.json`（引脚、电平、显示、CSI）→ `k230_pack.py`。
2. CanMV IDE/VSCode 里打开 `/sdcard/main.py`（或烧录/上传）运行，先看 IDE 终端 `TX HELLO ... camera/uart/lcd` 字段；若 `uart:"no-pins"` 说明引脚未填；若 `camera:"fail: ..."` 按消息调 Sensor id/分辨率/像素格式。
3. 单独验证 UART：接 USB-TTL 到电脑或与 ESP32 交叉接线共地，115200 8N1，看是否有 `KV1|...` 行；如果直接接 ESP32 GPIO38/47，由 r5 抓启动日志确认是否收到并解析。
4. 扫 PARK-A01 类二维码 3 帧稳定后应出现一帧 `VISION`，同时 HELLO/HEARTBEAT 正常；拍照/日志入 `0.47/evidence/`（由 r1/r5 统一管理）。
