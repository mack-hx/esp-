# CanMV K230 API 事实清单（r7 只读研究，2026-12-26）

> 仅基于公开文档核查，无实机验证；每条附来源 URL。标「未证实/因板而异」的必须实机或查原理图确认。

## 1. 摄像头采集

- 官方 QR 码例程导入与流程属实：`from media.sensor import *`、`from media.display import *`、`from media.media import *`；`sensor = Sensor(width=..., height=...)` → `sensor.reset()` → `sensor.set_framesize(...)` → `sensor.set_pixformat(Sensor.GRAYSCALE)` → `sensor.run()` → 循环 `sensor.snapshot()`。来源：https://raw.githubusercontent.com/kendryte/k230_canmv_docs/main/zh/example/omv/qrcodes.md
- 官方例程的初始化/清理顺序：先 `Display.init(...)`，再 `MediaManager.init()`，再 `sensor.run()`；循环里 `os.exitpoint()`、`img = sensor.snapshot()`、`Display.show_image(img)`、`gc.collect()`；结束后 `sensor.stop()` → `Display.deinit()` → `os.exitpoint(os.EXITPOINT_ENABLE_SLEEP)` → `time.sleep_ms(100)` → `MediaManager.deinit()`。`time.sleep_ms` 在官方例程里只出现在收尾的 `finally`，主循环内没有（同源）。
- `Sensor(id=None, width=1920, height=1080, fps=60, lane_pref=VICAP_MIPI_2LANE, ...)`；`id` 0–2 对应 CSI，具体接线因板而异；构造后必须 `reset()`；`set_framesize` 宽度按 16 像素对齐；`run()` 必须在 `MediaManager.init()` 之后，`stop()` 必须在 `MediaManager.deinit()` 之前。来源：https://raw.githubusercontent.com/kendryte/k230_canmv_docs/main/zh/api/mpp/k230_canmv_sensor_module_api_manual.md
- 常见分辨率：QVGA 320x240、VGA 640x480、HD 1280x720、FHD 1920x1080、WQXGA2 2592x1944（同 Sensor API）；像素格式：`RGB565`、`RGB888`、`RGBP888`、`YUV420SP`、`GRAYSCALE`（同 Sensor API）。实际支持集合因传感器型号/板卡 defconfig 而异，可 `Sensor.list_mode()` / `sensor.get_sensor_name()` 查询（同 Sensor API）。

## 2. 二维码识别

- `img.find_qrcodes()` 存在；返回对象列表，官方取内容写法为 `code.payload()`。来源：https://raw.githubusercontent.com/kendryte/k230_canmv_docs/main/zh/example/omv/qrcodes.md 、https://www.kendryte.com/k230_canmv/zh/main/api/openmv/image.html
- QRCode 对象另有 `rect()`、`corners()`、`version()`、`ecc_level()`、`mask()`、`data_type()`、`eci()`；同时可用索引 `code[4]` 取 payload（同 image.html）。
- 置信度字段：文档未见 → **未证实**，不要依赖。
- 无码时返回值：未见逐字说明 `None` 还是空列表 → **未证实**；官方用法是直接 `for code in img.find_qrcodes():`，按空列表处理即可。

## 3. UART

- 导入与映射：`from machine import UART, FPIOA`；`fpioa = FPIOA(); fpioa.set_function(pin, FPIOA.UART1_TXD)` 写法属实，官方 K230 v3 问答确认「先配置引脚为 UART 功能，再 `UART(UART.UART1, ...)`」。来源：https://www.kendryte.com/answer/questions/10010000000002000 、https://raw.githubusercontent.com/kendryte/k230_canmv_docs/main/zh/api/machine/k230_canmv_uart_api_manual.md
- 构造：`UART(id, baudrate=115200, bits=UART.EIGHTBITS, parity=UART.PARITY_NONE, stop=UART.STOPBITS_ONE, timeout=0)`；`bits` 可选 `FIVEBITS/SIXBITS/SEVENBITS/EIGHTBITS`；`parity` 可选 `PARITY_NONE/PARITY_ODD/PARITY_EVEN`；`stop` 可选 `STOPBITS_ONE/STOPBITS_TWO`；`init(...)` 可重配（同官方 UART API）。
- 方法：`uart.write(buf)` 返回写入字节数；`uart.read([nbytes])` 返回 bytes；`uart.readline()`、`uart.readinto(buf[, nbytes])`、`uart.deinit()`（同官方 UART API）。
- `uart.any()`：官方 API 页未列，但嘉楠官方问答明确「目前不支持串口接收中断……可以使用 any 方法来判断是否有数据」→ 存在，用于轮询。来源：https://www.kendryte.com/answer/questions/10010000000008538
- 可用 UART 编号存在文档冲突：官方 UART API 称 UART0 被小核 SH 占用、UART3 被大核 SH 占用，用户可用 UART1/UART2/UART4（raw UART API 同源）；立创庐山派文档表格写可用 UART1–UART4、UART0 被 RT-Smart finsh 占用，并给出 UART3 例子（fpioa.set_function(11, FPIOA.UART2_TXD)、set_function(12, FPIOA.UART2_RXD)）。→ **因板/固件而异**，优先 UART1/UART2/UART4。
- 立创·庐山派 K230 引脚：UART2 = GPIO11 TX / GPIO12 RX（GH1.25 座与 40-pin pin11/pin13 同脚）；UART1 = 40-pin pin08 GPIO3 TX / pin10 GPIO4 RX（另有 GPIO40/41，与 CSI1 IIC 复用）；UART3 = GH1.25 GPIO50/51、40-pin pin37 GPIO32 / pin40 GPIO33；UART4 = GPIO48/49（与 CSI0 IIC 复用）或 GPIO36/37（音频复用）。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/hardware-resources/uart.html
- 立创·庐山派 Lite-K230D 引脚：UART1 = GPIO3/GPIO4；UART3 = GPIO32/GPIO33（GH1.25 与 pin37/40 同脚）；UART2 = GPIO11/GPIO12。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/hardware-resources/uart.html
- 电平：接线前确认板卡 IO 域是 1.8 V 还是 3.3 V，禁止接 5 V UART（官方 UART API 警告，同源）。

## 4. 屏幕显示

- `Display.init(type=None, width=None, height=None, osd_num=1, to_ide=False, fps=None, quality=90)`；必须在 `MediaManager.init()` 之前调用；`Display.deinit()` 在 `sensor.stop()` 之后、`MediaManager.deinit()` 之前（lckfb Display 文档、官方 Display API 一致）。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/image-recog/display.html 、https://www.kendryte.com/k230_canmv/zh/v1.4/api/mpp/K230_CanMV_Display模块API手册.html
- ST7701 写法属实：`Display.init(Display.ST7701, width=800, height=480, to_ide=True)`（3.1 寸 MIPI LCD；默认 800x480@30，可竖屏 480x800，具体屏参因板而异）。HDMI 为 `Display.init(Display.LT9611, width=1920, height=1080, to_ide=True)`。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/image-recog/display.html
- `to_ide=True`：把屏幕输出传到 CanMV IDE 预览，开启更占内存；`quality` 仅在 to_ide=True 时有效，范围 [10,100]（同源）。
- 虚拟显示枚举名是 `Display.VIRT`（默认 640x480@90，自定义 64x64–4096x4096、1–200 fps，`fps` 仅 VIRT 有效）；`Display.VIRTUAL` 在官方文档/例程中未出现 → **未证实**，不要写 `Display.VIRTUAL`。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/image-recog/display.html 、https://www.kendryte.com/k230_canmv/zh/v1.4/api/mpp/K230_CanMV_Display模块API手册.html
- `Display.show_image(img, x=0, y=0, layer=None, alpha=255, flag=0)`；无屏幕时可只 `Display.init(Display.VIRT, width=..., height=..., fps=...)` 走 IDE 预览，或者干脆不初始化 Display、只做识别与串口输出（不初始化时不要调 `Display.show_image/deinit`）。来源：同 Display 文档、raw QR 例程 `Display.init(Display.ST7701, to_ide=True)` 分支。
- 固件版本差异：官方 Display API 注明「该模块自固件版本 V0.7 起有显著更改，V0.7 之前参考旧版文档」→ v0.2/v1.x 写法不能照抄。来源：https://www.kendryte.com/k230_canmv/zh/v1.4/api/mpp/K230_CanMV_Display模块API手册.html

## 5. 离线自启动与烧录部署

- 固件烧在 TF 卡（SDCARD）上：CanMV MicroPython 固件为 `CanMV-K230_micropython*.img`，下载的 .gz 需先解压，烧录只选 .img，写入会覆盖 TF 卡原有数据。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/quick-start.html
- 虚拟 U 盘：自 CanMV V0.5 起支持，启动后电脑出现名为 `CanMV` 的设备（TF 卡虚拟为 U 盘，内含当前镜像配套示例代码）。Windows 为「此电脑」→ `CanMV` 盘。来源：https://www.kendryte.com/k230_canmv/zh/main/faq.html
- macOS 挂载路径名：官方 FAQ 未写 macOS；有用户 issue 报告 macOS 上不存在 `/Volumes/CanMV`，只看到 `/dev/cu.usbmodem*` 串口 → **未证实/因系统与固件版本而异**，实机用 `ls /Volumes` 并查 `system_profiler SPUSBDataType` 确认；没有 U 盘时可走 IDE/VSCode 扩展上传或串口。来源：https://github.com/kendryte/canmv_ide/issues/9 、https://www.kendryte.com/k230_canmv/zh/main/faq.html
- 自动运行脚本：开机自动运行 MicroPython 脚本，查找 TF 卡（sdcard 目录）下 `boot.py`（可选、不能死循环）与 `main.py`。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/software/offline-run.html
- `main.py` 的路径：官方问答称放在 `/sdcard/main.py` 自动运行（与上条 sdcard 根目录一致）；不同固件版本是否有别的入口（如 `/data`、udisk）→ **未证实**，按 `/sdcard/main.py` 写，实机确认。来源：https://www.kendryte.com/answer/questions/10010000000007789 、https://www.kendryte.com/k230_canmv/zh/main/faq.html
- 烧录方式（均经开发板 Type-C 写 TF 卡）：① `K230BurningTool`（嘉楠官方 GUI，推荐 Windows：按住 BOOT 再插 USB 进烧录模式，选镜像与目标介质 SDCARD，烧完确认并复位）。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/quick-start.html 、https://www.kendryte.com/k230_canmv/zh/v1.4/userguide/how_to_burn_firmware.html
- ② `k230_flash`（嘉楠 C++ CLI，github.com/kendryte/k230_flash）：`k230_flash_cli devices`；`k230_flash_cli flash 0 image.img --medium-type SDCARD --verify`；也支持 `flash 0x1000 bootloader.bin 0x8000 firmware.bin --medium-type EMMC`、`read`、`erase`、`--loader`、`--device-address`、`--auto-reboot`；介质名 `EMMC/SDCARD/SPI_NOR/SPI_NAND/OTP`；按平台提供预编译发布包。来源：https://raw.githubusercontent.com/kendryte/k230_flash/main/README.md
- ③ `k230_flash_py`（github.com/kendryte/k230_flash_py，PyPI 包名 `k230-flash`）：`pip install k230-flash`；`k230-flash --list-devices` / `python -m k230_flash --list-devices`；`k230-flash -m SDCARD /path/firmware.kdimg`；`k230-flash -m SDCARD 0x000000 uboot.img 0x400000 rtt.img`；默认介质 EMMC，写 TF 卡必须显式 `-m SDCARD`；macOS 可能需要 `brew install libusb`。来源：https://pypi.org/project/k230-flash/ 、https://github.com/kendryte/k230_flash_py
- `kflash` 不适用 K230：PyPI `kflash` 是 Kendryte K210 的 UART ISP 工具（板型 kd233/bit/goE/maixduino 等），与 K230 的 USB Boot 烧录完全不同。来源：https://pypi.org/project/kflash/
- 烧录模式：按住 BOOT 键再插 USB（或按住 BOOT+RESET 后松 RESET）进入 `K230 USB Boot Device`（VID 29f1 / PID 0230）；TF 卡启动的板子目标介质选 SDCARD，eMMC 板选 EMMC。来源：https://www.kendryte.com/k230_canmv/zh/v1.4/userguide/how_to_burn_firmware.html 、https://github.com/kendryte/k230_flash_py

## 6. 常见坑

- 摄像头/显示初始化顺序：`Display.init` → `MediaManager.init` → `sensor.run`；收尾顺序相反且必须成对：`sensor.stop` → `Display.deinit` → `MediaManager.deinit`；未 `MediaManager.init()` 就 `sensor.run()` 会报错（Sensor API 原文 MUST）。
- CanMV 版本差异：v0.2 → v0.5（引入虚拟 U 盘）→ v0.7（Display API 大改）→ v1.x；不同大版本示例不能互抄，优先用镜像自带示例。来源：https://www.kendryte.com/k230_canmv/zh/main/faq.html 、https://www.kendryte.com/k230_canmv/zh/v1.4/api/mpp/K230_CanMV_Display模块API手册.html
- K230D（Lite-K230D）与 K230 固件不可混用：两款板固件镜像不同，庐山派 K230 选带 LCKFB 标识的 K230 固件，Lite-K230D 选 `CanMV_K230D_Lushanpi_Lite...` 开头固件，烧错可能无法启动甚至硬件异常。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/quick-start.html
- UART 必须先 FPIOA 映射：只 `UART(UART.UART1, ...)` 不映射引脚，引脚不会出波形（官方 K230 v3 问答要求先配置引脚功能）。来源：https://www.kendryte.com/answer/questions/10010000000002000
- 板型探测：庐山派固件可用 `os.uname()[-1]` 判断（`k230_canmv_lckfb` 等）→ 具体取值因固件而异，未全面证实。来源：https://wiki.lckfb.com/zh-hans/lushan-pi-k230/hardware-resources/uart.html
- UART 中断不支持，只能轮询 `uart.any()`/`read`（Kendryte 官方问答）。来源：https://www.kendryte.com/answer/questions/10010000000008538

## 7. 对 r7 实现的建议

- 按标准写法直接写：`media.sensor/media.display/media.media` 导入与 `Display.init(Display.VIRT/ST7701, ..., to_ide=True)`、`Sensor.reset/set_framesize/set_pixformat/run/stop`、`img.find_qrcodes()` + `code.payload()`、`UART(UART.UART1, baudrate=115200, bits=UART.EIGHTBITS, parity=UART.PARITY_NONE, stop=UART.STOPBITS_ONE)`、`uart.write()`/`uart.any()`/`uart.read()`、`/sdcard/main.py` 自启动入口。
- 必须配置化、待实机核实：UART 编号（偏好 UART1/UART2/UART4，避开 UART0；UART3 两处文档冲突）与 TX/RX 引脚号 + 电平（1.8 V/3.3 V）；`Sensor(id=...)` CSI 口、分辨率/像素格式与 `fps`；显示类型（无屏走 VIRT 或不 init Display，带屏 ST7701/HDMI LT9611）与 `to_ide`；`find_qrcodes()` 返回值类型假设按「可能为 None 或空列表」双重防御；`Display.VIRTUAL` 不要用，写 `Display.VIRT`；`uart.any()` 存在但建议用 `hasattr/兼容封装` 并处理无数据情况。
- 烧录/部署：先确认板型（K230 标准版 vs Lite-K230D）与固件文件名匹配再烧；目标介质 SDCARD；macOS 下先 `ls /Volumes` 确认有无 `CanMV` 盘，没有则用 IDE/VSCode 扩展上传；不把 K210 `kflash` 用在 K230。
- 无硬件不可证实项汇总：macOS 是否自动挂载 `/Volumes/CanMV`、`main.py` 在各版本是否都在 `/sdcard`、`code.payload()` 的置信度字段、无码返回值、各板 UART3 是否可用。
