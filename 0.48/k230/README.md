# K230 智能公园视觉模块（r7 · 0.48/k230）

一句话状态：**主机侧代码、协议、打包/部署/回滚工具与测试全部落盘并通过仿真验证；K230 实机编译/运行/烧录尚未进行**（本机无 K230 设备、无 `/Volumes/CanMV`、无官方烧录 CLI，板型未知）。

## 能力边界（如实）

| 项 | 状态 | 证据 / 说明 |
|---|---|---|
| 协议 CRC/编码/解析（Python） | 已验证 | `tests/test_park_proto.py` 29 tests；golden 向量见 `PROTOCOL.md §2` |
| ESP32 参考 C 解析/组帧/JSON 取值 | 已验证（PC） | `gcc` 编译 `esp32_ref/k230_link.c` + `tests/test_k230_link_pc.c`：`1035 checks, 0 failed`；含 `\uXXXX`/代理对/转义键。**只是参考库，未接入 ESP32 主车固件** |
| 业务逻辑（HELLO 重试、心跳、QR 去抖、点位映射、CMD/ACK） | 已验证（PC） | `tests/test_park_logic.py` 38 tests |
| CanMV 胶水 `main.run()` | 已验证（桩硬件） | `tests/test_app_stub.py` 7 tests；覆盖正常流/无引脚/无运行时/摄像头失败/显示失败/未知板型/串口写失败 |
| 打包 / 部署 / 回滚 | 已验证（临时目录） | `tools/k230_pack.py`、`tools/k230_deploy.py`；`tests/test_flash_tool.py` 10 tests |
| 仿真端→线上字节→C 参考接收端互通 | 已验证（主机 + gcc） | `tests/test_interop_wire.py` 5 tests：`k230_sim.py --wire-out` → `tests/k230_rx_demo.c`（链接 `esp32_ref/k230_link.c`）；C 与 Python 解码逐帧一致，篡改 CRC 两侧同拒 |
| 独立对抗审查回归 | 已验证（PC/桩硬件） | `tests/test_review_adversarial.py` 19 tests（P1/P2 缺陷暴露用例，修复后全绿）；报告 `docs/review_round3.md` |
| 主机仿真出帧 | 已验证（仿真，非真机） | `python3 tools/k230_sim.py --frames 6` |
| CanMV 固件上运行 `main.py` | **未实机验证** | 需 K230 板卡；所有板级引脚/驱动为未验证占位 |
| 通过 USB 把 CanMV 镜像刷进 TF 卡 | **未做**（不属本工具） | 官方 `K230BurningTool` / `k230_flash` / `k230_flash_py`，需板卡进 BOOT 模式；见 `docs/canmv_api_facts.md §5` |

## 目录

```
0.48/k230/
  PROTOCOL.md                 K230 ↔ ESP32 串口行协议 v1（含实值 golden、边界差异）
  app/main.py                 CanMV 胶水：摄像头/可选屏/UART/主循环/降级
  app/park_logic.py           ParkBrain：HELLO/心跳/VISION 去抖/CMD/PONG/ACK
  app/park_proto.py           行协议编解码 + LineReader + CRC-16/CCITT-FALSE
  app/board_profiles.py       板型档（generic-canmv-k230：引脚 null，未验证）
  app/park_config.example.json  示例配置；部署时成为设备上的 park_config.json
  esp32_ref/k230_link.{h,c}   ESP32 侧参考解析器（PC 可测，未入主车）
  tools/k230_sim.py           主机仿真（桩硬件）输出真实编码帧
  tools/k230_pack.py          打包 → dist/k230-sdcard/ + dist/k230-sdcard.zip + manifest(sha256)
  tools/k230_deploy.py        部署到已挂载卷：校验/备份/回读 sha256/--rollback
  tests/                      Python unittest ×4 + C 测试 ×1
  docs/canmv_api_facts.md     CanMV API 公开资料核查（附来源 URL）
  docs/k230_vision_module.md  0.47 现状盘点与集成边界
  本轮交付报告位于 0.48/docs/k230_report.md（r1 指定位置）
```

## 本机可复跑的命令（全部在 0.48/k230 下）

```bash
# Python 测试（108 个 = 基础 84 + 互通 5 + 对抗回归 19；互通需 gcc）
python3 tests/test_park_logic.py
python3 tests/test_park_proto.py
python3 tests/test_app_stub.py
python3 tests/test_flash_tool.py
python3 tests/test_interop_wire.py
python3 tests/test_review_adversarial.py

# ESP32 参考 C 解析器（1035 checks）
gcc -std=c99 -Wall -Wextra -Werror -O2 -I esp32_ref esp32_ref/k230_link.c tests/test_k230_link_pc.c -o /tmp/k230_link_test
/tmp/k230_link_test

# 主机仿真
python3 tools/k230_sim.py --frames 40

# 打包 / 检查设备 / 部署
python3 tools/k230_pack.py
python3 tools/k230_deploy.py --dry-run          # 无挂载卷 → 退出码 3 + NO_K230_VOLUME
python3 tools/k230_deploy.py --target /Volumes/CanMV   # 需真实挂载的 K230 卷
```

## 部署与回滚流程

1. `python3 tools/k230_pack.py` 生成 `dist/k230-sdcard.zip`（含 `manifest.json`，逐文件 sha256）。
2. 把实板参数写进 `app/park_config.example.json` 后重新打包（或部署后在目标卷上直接编辑 `park_config.json`；重新部署会覆盖它，但旧文件会进备份目录可回滚）。
3. 用 K230 暴露 `/sdcard` 的挂载卷路径执行 `python3 tools/k230_deploy.py --target <MOUNT>`：
   - 部署前校验包内每个文件 sha256；目标目录若有无关文件且无本工具标记 `.k230-park-manifest.json`，**拒绝**除非 `--force`；
   - 覆盖前把目标已有文件备份到 `<MOUNT>/.k230-backup/<时间戳>/`；同一秒多次部署自动改用 `<时间戳>-2/-3…`，不覆盖旧备份；
   - 目标里的符号链接：叶文件只删链接本身、不跟随读写卷外文件；中间目录是符号链接则拒绝部署；
   - 写入后回读 sha256 校验，全部一致才写 `.k230-park-manifest.json`（记录本次新建文件 `created` 列表）。
   - 自动探测只认已带 `.k230-park-manifest.json` 的卷；**首次部署必须显式 `--target <MOUNT>`**，不会凭目录名认领无关 U 盘。
4. 回滚：`python3 tools/k230_deploy.py --rollback <MOUNT>/.k230-backup/<时间戳> --target <MOUNT>`。回滚会恢复被覆盖文件、删除本次部署新建的文件与空目录并移除 marker；更早的备份链由用户继续指定。
5. 上电后 CanMV 固件自动运行 `/sdcard/main.py`（官方资料称路径为 `/sdcard/main.py`，因固件版本而异，待实机确认）。若只想用 CanMV IDE/VSCode 手动运行，上传 `dist/k230-sdcard/` 内容到 `/sdcard/` 即可。

板级配置（`park_config.json`，由示例复制；路径查找顺序 `/sdcard/park_config.json` → `/sdcard/app/park_config.json` → 代码目录）：
- `board_overrides.uart.tx_pin / rx_pin`：K230 侧 IO 号；**默认 null → 不初始化 UART**（`uart:"no-pins"`，仅 IDE 终端可看 TX 日志）。`uart.id` 默认 `UART1`；`tx_func/rx_func` 默认 `UART1_TXD/RXD`；波特率 115200 8N1。
- `board_overrides.display`：`mode` 由顶层 `display` 控制：`"off"` 不初始化 Display；`"auto"` 尝试 `driver`（默认 ST7701 800×480 to_ide=true），**失败自动降级为无屏识别**（HELLO `lcd:"fail"`，摄像头照常）。
- `board_overrides.sensor_id`：CSI 口编号（顶层 `board_overrides.sensor_id`，与 `board_overrides.display.sensor_id` 等价，顶层优先）；null 用默认。`max_qr_chars` 指 UTF-8 字节上限（默认 256）。`board_overrides.framesize` 可改分辨率（默认 640×480 RGB565）。
- 引脚/驱动/供电电平必须查实板原理图；ESP32 侧规则为 UART1 GPIO38(TX)/GPIO47(RX)，交叉接 K230 RX/TX 并共地。

## 与团队的接口

- **ESP32 主车（r2/r5）**：参考 C 解析器在 `esp32_ref/`，接口 `k230_parser_init/feed`、`k230_build_frame`、`k230_crc16`、`k230_json_get_str/get_int`；接入与否由 r2/r5 决定，**本轮未改 main_car 任何文件**。
- **网页/OneNET（r4）**：K230 不直连 OneNET、不涉及语音模块；演示可用 `tools/k230_sim.py` 的帧输出作为“模拟 K230 数据源”，页面须标注模拟。
- **串口/烧录（r5）**：K230 走自身挂载卷/官方烧录工具，不使用 ESP32 串口；`tools/k230_deploy.py` 不碰 `/dev/cu.*`。

## 待实机清单（需用户/硬件提供）

1. K230 板卡型号（庐山派 K230 / Lite-K230D / 其他）与当前 CanMV 固件版本。
2. K230 侧 UART 编号、TX/RX 引脚、IO 电平（1.8 V / 3.3 V），以及是否与 ESP32 共地、实际接法。
3. macOS 上连接后是否出现 `/Volumes/CanMV` 或串口；如何向 `/sdcard` 传文件（虚拟 U 盘 / IDE）。
4. 屏幕型号与驱动（无屏则设 `display:"off"`）、摄像头 CSI 口与可用分辨率。
5. 二维码内容规范与点位表（`zone_map`/`zone_prefix` 目前为示例 PARK-A01 等）。
