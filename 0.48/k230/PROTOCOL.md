# K230-Park-Link v1 — K230 ↔ ESP32 视觉识别串口协议

状态：**设计定稿待实机联调**（K230 侧有主机仿真与参考解析器测试；ESP32 主车固件尚未接入，由 r2/r5 决定集成）。

## 1. 物理层

| 项 | 值 | 依据 / 状态 |
|---|---|---|
| 接口 | UART 115200 8N1，3.3V TTL | `.workbuddy-ai/rules/peripheral-config.md` 第 7 节（设计值，未实测） |
| ESP32 侧引脚 | UART1 TX = GPIO38，RX = GPIO47 | `.workbuddy-ai/rules/pin-config.md` 第 60–64 行 |
| 接线 | ESP32 GPIO38(TX) → K230 RX；ESP32 GPIO47(RX) ← K230 TX；GND 共地 | 交叉接法；K230 侧引脚待确认板型后填 `app/board_profiles.py` |
| ESP32 现状 | **0.47 主车/副车源码没有任何 `uart_driver_install` / UART1 代码**，该链路目前只是文档设计 | grep 证据见 `docs/k230_vision_module.md` |
| K230 现状 | 仓库无 K230 代码、无固件、无工具链；本机无 K230 串口/CanMV U 盘/烧录工具 | 见同一文档 |

主车同时用 GPIO39/40 (UART2) 接 CI-03T 语音模块（9600），与 K230 互不冲突。

## 2. 帧格式（ASCII 行协议）

每帧一行，以 `\n` 结束，仅可打印 ASCII：

```
KV1|<seq>|<type>|<json>|<crc16>\n
```

- `KV1`：协议魔数/版本。
- `seq`：发送方单调递增十进制整数，0…4294967295 回绕；接收方的 `ACK` 带回被确认的 seq。
- `type`：大写事件类型（见 §3）。
- `json`：紧凑 JSON 对象，**不得包含换行**；`ensure_ascii=True` 产出，因此不会出现非 ASCII 字节。
- `crc16`：4 位小写十六进制，CRC-16/CCITT-FALSE（poly 0x1021，init 0xFFFF，不反射，xorout 0x0000），计算范围为 `<seq>|<type>|<json>` 的 UTF-8/ASCII 字节，**不含** `KV1|`、第四个 `|` 与 `\n`。
- 接收方解析：按 `\n` 切行；只认以 `KV1|` 开头的行；`line.split('|', 4)` 得 5 段；先校验 CRC 再解析 JSON；未知 `type` 忽略但计数；非法帧丢弃并计数，不得影响后续帧。
- 单帧长度上限 512 字节（含 `\n`）；K230 侧超长直接不发送并记日志。参考解析器行缓冲 512 字节，溢出时丢到下一个 `\n` 重新同步。
- 行缓冲必须以 `\n` 重置，不因非法行卡死；`\r` 在行尾需容忍（`\r\n`）。

参考测试向量（`tests/test_park_proto.py` 与 `tests/test_k230_link_pc.c` 共用；crc16 为整帧最后一个字段的实值）：

| seq | type | json | crc16 |
|---|---|---|---|
| 1 | PING | `{"ts":0}` | `11a7` |
| 0 | ACK | `{"seq":0}` | `4448` |
| 1 | CMD | `{"cmd":"ping","ts":1766760000000}` | `580b` |
| 0 | HELLO | `{"fw":"k230-park","ver":"1.0.0","camera":"ok","lcd":"off","uart":"ok"}` | `f871` |
| 5 | VISION | `{"qr":"PARK-A01","zone":"rose-garden","conf":100,"ts":5120}` | `b155` |
| 6 | HEARTBEAT | `{"uptime":6000,"fps10":287,"frames":172,"qr_seen":true,"rx":1,"bad":0}` | `2856` |
| 7 | CMD | `{"cmd":"ping","ts":123456}` | `2c10` |
| 8 | PONG | `{"ts":123456}` | `c21c` |
| 4294967295 | ACK | `{"seq":4294967294}` | `035d` |
| 42 | FUTURE_EVT | `{"k":"v"}` | `a8fb` |
| 3 | VISION | `{"qr":"A|B"}` | `4ad6` |

CRC 单元向量：`""`→`ffff`，`"123456789"`→`29b1`。

## 3. 报文

### 3.1 K230 → ESP32

| type | 触发 | json 字段 |
|---|---|---|
| `HELLO` | 上电/启动完成后，每 2 s 重发，最多 5 次，收到 ACK 即停 | `fw`:"k230-park", `ver`:"1.0.0", `camera`:"ok"\|"fail"\|"off"\|"no-driver", `lcd`:"ok"\|"fail"\|"off", `uart`:"ok"\|"disabled"\|"no-pins"\|"no-driver"\|"error"（详细原因只在 K230 summary，不进帧） |
| `VISION` | 识别到二维码且通过去抖（同一 payload 连续稳定 ≥ `stable_frames` 帧）后发一次；同一 payload 再次上报需先连续缺失 ≥ `absent_ms`；不同 payload 立即上报 | `qr`:字符串（按 UTF-8 字节 ≤ `max_qr_chars` 默认 256，超出截断并置 `trunc`:true；若转义后 JSON 超过 440 字符会继续收窄并置 `trunc`:true，`zone` 仍按原始完整 payload 映射）, `zone`:字符串或 null（映射见 `config.zone_map`，未命中为 null）, `conf`:整数 0–100（CanMV QR 无置信度时为 100）, `ts`:K230 单调毫秒 |
| `HEARTBEAT` | 每 `heartbeat_ms`（默认 1000）一帧 | `uptime`:ms, `fps`:一位小数的整数×10（如 287 表示 28.7，避免浮点格式差异）→ 实际用 `fps10`:整数, `frames`:累计帧数, `qr_seen`:bool, `rx`:收帧计数, `bad`:累计坏帧计数（CRC/格式/溢出/非 `KV1|` 行；UART 读异常、摄像头异常不计入） |
| `PONG` | 收到 `CMD {"cmd":"ping"}` | `ts`:回显的请求 ts |
| `ACK` | 仅对收到的 `CMD` 回 ACK：延迟 `ack_delay_ms`（默认 100 ms）后发出；延迟窗口内多个 CMD 只保留最新 seq 合并确认，已发 ACK 后的下一条 CMD 另发一帧。`HEARTBEAT`/未知帧不触发 ACK | `seq`:被确认的 CMD seq |

### 3.2 ESP32 → K230

| type | json 字段 |
|---|---|
| `ACK` | `seq`:最近收到的 K230 帧 seq |
| `CMD` | `{"cmd":"ping","ts":<ms>}` → 回 `PONG`；`{"cmd":"set_mode","value":"qr"\|"idle"}` → 回 `ACK`，idle 时不推理（仍发 HEARTBEAT）；`{"cmd":"set_heartbeat","ms":<200..10000>}` → 调整心跳周期 |

未知 `CMD` 一律回 `ACK` 并忽略（前向兼容）。K230 不依赖 ACK 才能继续发帧（UART 无重传，状态类数据以最新为准）。

## 4. 示例帧

```
KV1|0|HELLO|{"fw":"k230-park","ver":"1.0.0","camera":"ok","lcd":"off","uart":"ok"}|f871
KV1|5|VISION|{"qr":"PARK-A01","zone":"rose-garden","conf":100,"ts":5120}|b155
KV1|6|HEARTBEAT|{"uptime":6000,"fps10":287,"frames":172,"qr_seen":true,"rx":1,"bad":0}|2856
```

HELLO 的 `lcd` 取实际显示状态（`park_config.json` 的 `display:"auto"` 且驱动初始化成功时为 `"ok"`，`"off"` 时为 `"off"`）。

### 4.1 参考实现与已知边界差异

- Python 编码/解析：`app/park_proto.py`；ESP32 参考 C：`esp32_ref/k230_link.h` / `k230_link.c`（PC 测试 `tests/test_k230_link_pc.c`：1035 checks；仅参考实现，**尚未接入主车固件**）。
- 接收端 C 更宽松（不影响互通）：type 最长 11（Python 限 10）；JSON 粗检上限 447（Python 440）；C 容忍大写 crc hex 但只输出小写，Python 仅收小写；C 只做 `{…}`/长度/可打印 ASCII 粗检，JSON 合法性由 `k230_json_get_*` 负责；`k230_json_get_str` 已支持标准转义与 `\uXXXX`（含代理对→UTF-8，与 Python `_esc_string` 互通）；含转义键名的条目在顶层扫描时被跳过（不匹配也不阻断后续键）。
- 重同步：两侧都按行尾最后一个 `|` 定位 crc，JSON 字符串值内的 `|` 可正常收发；垃圾前缀必须以 `\n` 终止才重同步，行内 `xxKV1|` 整行计 bad；超长（≥512 字节未见 `\n`）丢到下一个 `\n`，其中内嵌的合法帧也整行丢弃。
- `ACK`/`CMD` 共用 `seq` 空间：K230 的 HELLO 序号会因中间插入 HEARTBEAT 而不连续（如 0,2,5,8,11），只保证单调递增。

## 5. 与上层（OneNET / 网页 / App）的关系

K230 数据不直接进 OneNET。建议后续由 ESP32 接收 `VISION` 后经现有 OneNET 物模型上报（具体属性名由 r1/r4 定，本轮**不新增**任何车端/云端字段，也不改主车源码）。r4 网页的“智能公园”如需展示视觉识别结果，可先以本协议的模拟器输出做演示数据源，并在页面标注模拟。
