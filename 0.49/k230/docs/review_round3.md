# K230 视觉模块（r7）第 3 轮对抗式审查报告

- 审查对象：`0.49/k230/`（`app/`、`PROTOCOL.md`、`esp32_ref/`、`tools/`、`tests/`），源码未做任何修改；仅新增本报告与 `tests/test_review_adversarial.py`。
- 环境：macOS 主机，`python3`（CPython，仅作主机仿真）、`gcc`（Apple clang）；**无 K230 硬件**，未做实机、烧录、串口或摄像头验证。
- 基线（r7 原样，全部通过）：
  - `python3 tests/test_park_proto.py` → Ran 29 tests OK
  - `python3 tests/test_park_logic.py` → Ran 38 tests OK
  - `python3 tests/test_app_stub.py` → Ran 7 tests OK
  - `python3 tests/test_flash_tool.py` → Ran 10 tests OK
  - `gcc -std=c99 -Wall -Wextra -Werror -O2 -I esp32_ref esp32_ref/k230_link.c tests/test_k230_link_pc.c -o /tmp/k230_link_test && /tmp/k230_link_test` → `k230_link_pc: 1034 checks, 0 failed`
- 新增对抗测试（r7 原样）：`python3 tests/test_review_adversarial.py` → `Ran 19 tests ... FAILED (failures=20)`（1 个 subTest 展开成 2 个失败；全部为有意保留的失败暴露测试，无 ERROR）。单独运行某条：`python3 tests/test_review_adversarial.py TestCls.test_name`。

## 问题总表

| ID | 级别 | 问题 | 证据（测试 / 位置） |
|---|---|---|---|
| R3-01 | P1 | `Display.init()` 在 CanMV 返回 `None`，`self.display` 恒为 `None`：`show_image` 永不调用（无预览），`Display.deinit` 永不调用 | `main.py:130,168,315`；`test_bug_p1_display_init_return_none_disables_preview_and_deinit` |
| R3-02 | P1 | 非 ASCII/多引号/接近上限的 VISION payload 超 `MAX_JSON_CHARS=440` 被 `encode_frame` 返回 `None`，VISION **静默永不发送**，且去抖已记为“已上报” | `park_logic.py:238-249,167-173`，`park_proto.py:93-110`；`test_bug_p1_vision_cjk_70_...`、`test_bug_p1_vision_quote_heavy_ascii_never_emitted` |
| R3-03 | P1 | QR 截断按字符不按 UTF-8 字节：300 字节中文（100 字符）不截断、`trunc` 不置位，随后整帧超长被丢 | `park_logic.py:238-240`；`test_bug_p1_vision_300byte_cjk_not_byte_truncated` |
| R3-04 | P1 | 部署工具跟随目标卷内符号链接：`flash` 与 `rollback` 可写穿到目标目录之外的文件 | `k230_deploy.py:102,108,136`；`test_bug_p1_flash_follows_symlink_outside_target`、`test_bug_p1_rollback_follows_symlink_outside_target` |
| R3-05 | P1 | ESP32 C 参考解析器 `k230_json_get_str` 不处理 `\uXXXX`/转义，K230 `dumps_compact` 对所有非 ASCII 必转义 → 中文 QR/zone 在 C 侧读不到 | `k230_link.c:417-454`；`test_bug_p1_c_python_encoded_cjk_qr_unreadable` |
| R3-06 | P2 | ACK 行为与 PROTOCOL 不一致：文档“收到任何帧都 ACK、1 s 内合并”，实现只对 `CMD` 回 ACK，默认窗口 100 ms | `park_logic.py:260-265,285-287`；文档第 3.1 节 |
| R3-07 | P2 | `seq_s.isdigit()` + `int()` 对 Unicode 数字：`²` 抛 `ValueError`（未按 None 返回），`١`/`１` 被当 seq=1 接受；C 侧仅接受 ASCII | `park_proto.py:161-163`；`test_bug_p2_superscript_digit_seq_raises`、`test_bug_p2_unicode_digit_seq_accepted` |
| R3-08 | P2 | `json.loads` 接受 `NaN`/`Infinity` 非标准 JSON | `park_proto.py:171`；`test_bug_p2_json_nan_accepted` |
| R3-09 | P2 | `main._default_now` 用墙钟 `time.time()`，非单调；时钟回退后心跳/HELLO/ACK/absent 全部停摆到墙钟追平 | `main.py:43-44`，`park_logic.py:201-218`；`test_bug_p2_clock_backwards_stalls_heartbeat`（97 tick 0 次 HEARTBEAT） |
| R3-10 | P2 | `LineReader.overflow_count` 从未并入 `bad`：溢出坏行被丢且不计数 | `main.py:300-306,365`；`test_bug_p2_line_reader_overflow_not_counted_in_summary_bad` |
| R3-11 | P2 | UART/摄像头异常被计入 `bad`（坏帧计数）：UART 读异常一次 bad=1；摄像头 snapshot 连续异常 5 轮 bad=5 | `main.py:305-306,330-331`；`test_bug_p2_camera_snapshot_exceptions_counted_as_bad_frames`、`test_bug_p2_uart_exceptions_counted_as_bad_frames` |
| R3-12 | P2 | README 的 `board_overrides.sensor_id` 不生效（只认 `board_overrides.display.sensor_id`） | `main.py:142`、`board_profiles.py` `get_profile`；`test_bug_p2_documented_board_overrides_sensor_id_ignored` |
| R3-13 | P2 | 部署同一秒（同 `now`）共用备份目录，后一次覆盖前一次备份，历史配置丢失 | `k230_deploy.py:87`；`test_bug_p2_same_second_backup_overwritten` |
| R3-14 | P2 | `rollback` 只恢复旧文件，不删除部署新建的 `app/`、`park_config.json`，`.k230-park-manifest.json` 仍留（声明部署版本），非完整回滚 | `k230_deploy.py:125-139`；`test_bug_p2_rollback_leaves_new_files_and_marker` |
| R3-15 | P2 | 自动探测只按卷名包含 `k230`/`canmv` 取 `found[0]`：无关空目录 `k230_usb_disk` 被自动选中并写入 | `k230_deploy.py:166-175`；`test_bug_p2_autodetect_writes_unrelated_empty_dir` |
| R3-16 | P2 | C 侧 JSON key 扫描遇转义 key 直接停止，其后所有 top-level key 不可读（`get_str`/`get_int` 均返回 0/0） | `k230_link.c:299,355-`；`test_bug_p2_c_escaped_key_hides_following_keys` |
| R3-17 | P2 | 配置数值未防御：`ParkBrain`/`VisionDebouncer` 多个字段裸 `int()`，非法值抛异常；与“配置失败降级/夹取”风格不一致 | `park_logic.py:136-139`；代码审查，未单独写测试 |
| R3-18 | P2 | 去抖重报边界：`A(已报)→稳定B→再一次稳定A` 时 A 不检查 `absent_ms` 就直接重报（`_absent_since` 只在 `qr` 为空时累计，候选/计数与它独立） | `park_logic.py:93-118`；探针实测见下 |
| R3-19 | P2 | “超长帧不发送并记日志”无实现：`_emit` 静默 `return None`，无日志/计数器；`trunc` 丢失后无可观测性 | `park_logic.py:167-173`；同上 R3-02 |
| R3-20 | P2 | 打包/校验清单：`k230_pack.FILES` 硬编码（新增 `app/` 模块会漏）；`read_bundle` 必选文件不含 `app/board_profiles.py`；manifest note 提 `--push-config` 但 deploy 无此参数 | `k230_pack.py:23-28,61`、`k230_deploy.py` `read_bundle` |
| R3-21 | P2 | 解析器 C/Python 未文档化差异：Python `parse_line` 去掉任意多个尾部 `\r`（C 只去一个）；Python 接受 JSON 中 tab（C `valid_json` 拒 `<0x20`）；Python 重复 key 取最后一个（C 取第一个） | `park_proto.py:131-176`、`k230_link.c` |
| R3-22 | P2（未证实） | `os.path.exists` 在 CanMV MicroPython 上可能不存在：micro:bit/上游常见 port 不含 `os.path`；一旦缺失，`run()` 配置候选静默跳过、`load_config` 异常回默认 → pin 回 null、UART 不初始化、zone_map 丢失 | `main.py:241`、`park_logic.py:load_config`；**无设备，未证实** |

未发现 P0（崩溃/数据不可恢复/默认路径必现整机失效）。R3-01/R3-02/R3-04 是实机或真实部署路径的 P1。

## 逐条证据与修法

### R3-01（P1）Display 误用：init 返回值是 None

- CanMV 源码（审阅时实际拉取，分支 `canmv_k230`）：
  - `https://github.com/kendryte/canmv_k230/blob/canmv_k230/port/modules/modmedia.display.c`：`py_display_init_wrap` 末尾 `return mp_const_none;`，并以 `MP_DEFINE_CONST_STATICMETHOD_OBJ(py_display_init_method, ...)` 注册；`show_image`/`deinit` 同为 staticmethod。
  - `https://github.com/kendryte/canmv_k230/blob/canmv_k230/port/builtin_py/media/display.py`：`from _media import Display`，`Display` 是类型对象，不是实例。
- `main.py:130` 把 `Display.init(...)` 的返回值存入 `self.display`；成功时它恒为 `None`，于是 `main.py:314-316` 的 `if sess.display is not None: show_image` 永不执行，`close()` 的 `Display.deinit` 也永不执行（`MediaManager.deinit` 照常执行，顺序约束被破坏），而 `display_status`/`lcd_state` 仍为 `ok`。测试输出：`show_image calls=0 ... summary display='ok:ST7701' lcd=['KV1|0|HELLO|{...\"lcd\":\"ok\"...}']`。
- 现有 `tests/test_app_stub.py` 的 `Display.init` 返回实例，属于非保真的桩，掩盖了问题，因此既有 7 个测试全绿。
- 修法：`self.display` 改为 bool 标志（如 `self.display_on = True/False`），调用一律走类：`Display.init(...)`、`Display.show_image(img)`、`Display.deinit()`；`Camera`/`Sensor`/`UART` 对象才存实例。并给 `test_app_stub.py`（或新增回归）换成返回 None 的保真桩。

### R3-02/R3-03/R3-19（P1/P1/P2）VISION 超长静默丢失、截断按字符

- 机制：`ParkBrain.on_image` 先按 `max_qr_chars=256` 个**字符**截断，再 `_emit` → `encode_frame` 检查 `len(payload) > 440`（**字符**）→ 返回 `None`；`_emit` 无日志无计数返回 `None`。`dumps_compact` 对非 ASCII 用 `\uXXXX`（一个中文 6 字符）、对 `"`/`\` 双写。
- 实测（`python3 tests/test_review_adversarial.py TestP1VisionEncoding`）：
  - `"汉"*70`：UTF-8 210 字节 ≤256，但 JSON 452 字符 >440 → 5 帧内 0 个 VISION，且 `deb.last_reported()` 已是该串（去抖状态已提交）。
  - `'"'*220`：220 字节 ASCII ≤256，JSON 472 字符 → 0 个 VISION。
  - `"汉"*100`：300 字节 >256，`len(qr)=100` 不触发截断，JSON 632 字符 → 0 个 VISION，`trunc:true` 从未出现。
- 影响：中国公园场景的中文 QR 内容、带引号/反斜杠的 payload 基本必现；ESP32 侧 `VISION reported=0`，且因为 `last_reported` 已置位，直到二维码消失 `absent_ms` 后才可能重试。
- 修法：① 先按 UTF-8 字节截断 ≤256（截断时置 `trunc:true`）；② 预算按 `encode_frame` 的真实长度（最好让 proto 提供 `max_str_chars` 或“构造后若超 440 就回退裁掉若干字符并置 trunc”）；③ 若仍无法编码必须记日志/计数（如 `vision_dropped`），且不要提前提交去抖状态。

### R3-04（P1）部署工具符号链接写穿

- `flash()`：`dst=os.path.join(target,rel)`；`if os.path.isfile(dst)` 跟随链接备份，随后 `open(dst,"wb").write(...)` 跟随链接写。`rollback()`：`shutil.copy2(src,dst)` 同样跟随目标路径的符号链接。`_safe_rel()` 只校验字符串不含 `..`，不解析目标卷内实际路径。
- 测试（`TestReviewDeploy`）：先正常部署，把 `target/main.py` 替换成指向卷外 `victim.txt` 的符号链接，再 `flash` → `victim.txt` 被写成 12,997 字节的 `app/main.py` 内容（`ORIGINAL-VICTIM` 丢失）。`rollback` 场景同理，`KEEP-ME` 被覆盖为备份的 `main.py` 内容。
- 影响：SD 卡/挂载卷被预置符号链接（或上一次部署被替换）时，工具会改写宿主任意可写文件；`--verify-sha256` 回读也读的是链接目标，无法发现。
- 修法：对 `target` 求 `realpath`；逐段检查 `os.path.islink` 或 `lstat`，拒绝任何符号链接组件；写文件用 `O_CREAT|O_EXCL|O_NOFOLLOW` 或写同目录临时文件后 `os.replace`（替换链接本身而非跟随）；rollback 同样处理。

### R3-05/R3-16（P1/P2）C 参考解析器与 Python 编码的互读缺口

- Python `dumps_compact`（`park_proto.py:61-90`）对非 ASCII 全部输出 `\uXXXX`，例如 `{"qr":"汉汉"}` → `{"qr":"\u6c49\u6c49"}`。C `k230_json_get_str` 遇任何 `\` 返回 -1（`k230_link.c:417-454`，header 已注明是限制）。测试用 gcc 编译最小 harness 实测：
  - `get_str('{"qr":"\\u6c49\\u6c49","zone":null}', "qr")` → `(-1, "")`，期望 `(1, "汉汉")`；即 K230 发中文 QR 时 ESP32 读不到。
  - `get_str('{"a\\"b":1,"cmd":"ping","ts":123}', "cmd")` → `(0, "")`（同一 JSON 的 `get_int("ts")` 也失败）。`json_find_top_value` 扫描 key 到 `\` 即停，导致转义 key 之后的所有 key 不可达——这是未文档化的解析 bug，不限于非 ASCII。
- 正常路径已验证互通：ASCII 字段、无转义值的 golden 帧 C/Python 双向逐字节一致（C 1034 checks + Python 29 tests）；`{"qr":"A|B"}` 等可读。`k230_json_get_int` 对负号/溢出/小数的边界已在 C 测试覆盖。
- 修法：C 侧 `k230_json_get_str` 增加 `\uXXXX`（含代理对转 UTF-8）与 `\" \\ \/ \b \f \n \r \t` 解码；key 扫描遇到转义时跳到字符串结束（或解析解码后的 key）；或 K230 侧对 qr/zone 不发转义（需协议同步改 C/ESP32 和 UTF-8 约定）。至少在 PROTOCOL/README 明确“ESP32 C 参考库不能读取含转义字符串”，并让 K230 对这类 payload 给出可观测告警。

### R3-06（P2）ACK 文档/实现偏差

- PROTOCOL 3.1 写“收到 ESP32 的任何帧后，对最近一帧 seq 回一次（1 s 内合并）”；`on_rx` 对 `ACK` 直接 `self.acked=True; return []`，随后 `if typ != "CMD": return []`，只对 `CMD` 排队 ACK；`ack_delay_ms` 默认 100（不是 1 s 窗口；ACK 发出后第二条 CMD 在 100 ms 后又会单独 ACK，不会合并进已发 ACK）。测试未单独覆盖，代码路径明确。
- 修法：二选一并同步文档：若要“任何帧都 ACK”，在非 ACK 分支统一排 ACK 并以 `now_ms - last_ack_sent >= 1000` 合并；否则把文档改为“仅 CMD 回 ACK，100 ms 延迟（同窗口内只保留最近一帧）”。

### R3-07/R3-08/R3-21（P2）`parse_line` 输入健壮性与 C 差异

- `seq_s.isdigit()` 在 CPython 对 `²`、`١`、`１` 为 True，`int('²')` 抛 `ValueError`；`int('١')`/`int('１')` 得 1。Python 主机仿真/测试解析畸形帧会异常，`main.run` 的 `except Exception` 会吞掉并丢同一 UART read 块中后续行；即使 MicroPython 的 `isdigit` 只认 ASCII，也建议两边一致地限定 ASCII。C `parse_seq` 只收 `'0'..'9'`，因此接受集合不一致。
- `json.loads` 接受 `NaN`（实测返回 `data={'cmd':'ping','ts':nan}`）；C 粗检也收帧但 `get_int` 返回 0，同样破坏“标准 JSON”约定。
- 修法：`seq_s` 用纯 ASCII 校验（如 `all('0' <= ch <= '9' for ch in seq_s)` 或正则 `[0-9]{1,10}`）并在 try 内 `int()`，异常返回 None；用 `json.loads(payload, parse_constant=...)` 拒绝 NaN/Infinity（MicroPython 不支持时可事后检查 data 中 float 的 `nan/inf`，或限制 `ts` 为 int）。
- 未文档化差异：`parse_line` 用 `rstrip('\r\n')` 去任意多个（C 只去一个 `\r`）；Python 接受 JSON 中 tab 空白（C `valid_json` 拒 `<0x20`）；重复 key Python 取最后、C 取第一。建议统一并在 PROTOCOL 列表补充。

### R3-09/R3-18（P2）时间源与去抖边界

- `_default_now = int(time.time() * 1000)` 是墙钟；时钟被 NTP/手动回拨后会回退。`ParkBrain.tick` 的 `now_ms - self._last_hb_at >= heartbeat_ms` 在差值为负时永不成立。实测：`start(100000)`、`tick(102000)` 已发一次心跳后 `tick(5000)`，之后 97 个 tick（6000..102000，96 s 墙钟）HEARTBEAT 次数为 0，直到时钟追过回退前时间。HELLO/ACK/absent 计时同理。文档 `ts` 称“K230 单调毫秒”，默认实现不是。
- 修法：K230 侧默认时钟用 `time.ticks_ms()`（或开机 ticks 差）而非 `time.time()`；`ParkBrain` 内做 `now_ms = max(now_ms, self._last_now_ms)` 单调钳制，并在 `ParkBrain` 对 HELLO/ACK/心跳的差值用钳制后的 `now_ms`，避免依赖墙钟。
- 去抖探针（`ParkBrain` 默认 `stable_frames=3, absent_ms=1500`，`on_image` 序列）：`A×3@1000/1030/1060` 在 1060 上报 A；`B×5@2000..2120` 在 2060 上报 B；`A×3@2500/2530/2560` 在 **2560 立即再次上报 A**。从 B 上报到 A 重报仅 500 ms，A 实际缺席 7 帧/1440 ms，均未达到 1500 ms；因为 `_last_reported` 为 B 时 A 走 `_count >= stable_frames` 分支，从不检查 `_absent_since`。`_absent_since` 只在 `qr` 为空时更新，且任何 `qr` 出现（包括 `qr == _last_reported`）都会把它清零。违反 PROTOCOL“同一 payload 再次上报需先连续缺失 ≥ `absent_ms`”。建议：`_last_reported` 非空期间，任何新候选（包括旧值 A）都需同时满足 `now_ms - _absent_since >= absent_ms` 才允许上报；`_absent_since` 应在最后一次看到 `_last_reported` 后开始计，并避免被同值帧/其他候选无条件清零。若产品语义其实是“换内容立即报，换回旧值也要先缺席”，在文档写清并以测试固定。

### R3-10/R3-11（P2）`bad` 计数语义

- 协议 HEARTBEAT 的 `bad` = 坏帧计数。测试：UART 读入 `b"A"*600 + b"\n" + 有效 CMD ping` → `rx=1`（ping 被处理）但 `summary["bad"]=0`；`LineReader.overflow_count` 内部为 1，从未并入 `brain.bad`（`main.py` 仅在 `on_rx` 异常/摄像头异常时自增）。反向：`UART.any()` 抛一次 → `bad=1, rx=0`；`Sensor.snapshot()` 连续 5 轮抛 → `bad=5, frames=0`（探针 26 轮 bad=26）。
- 修法：`main.run` 将 `reader.overflow_count`（以及 `feed` 丢弃的溢出行）纳入坏帧计数；UART/摄像头异常单独计数（如 `uart_errors`/`camera_errors`/`sensor_errors`）并在 summary 输出，不计入 `bad`（或文档明确 `bad` 包含两类并拆分字段）。另外，HELLO 的 `lcd` 状态用实际是否显示而非 `init` 返回值。

### R3-12/R3-17（P2）配置/文档

- `README` 写 `board_overrides.sensor_id`，但 `get_profile` 只合并 `uart/sensor/framesize/display` 四个 key（顶层 `sensor_id` 被丢），`main.py:142` 只读 `disp_cfg.get("sensor_id")`。若 `board_overrides.sensor_id=2` 被忽略，Sensor 构造 kwargs 只有 `{'width':640,'height':480}`（`test_bug_p2_documented_board_overrides_sensor_id_ignored`）。修法：在 `get_profile` 将 `overrides.sensor_id` 归入 `display`（或 main 从 `cfg["board_overrides"].get("sensor_id")` 读取），并同步 README/示例。
- `ParkBrain.__init__` 的 `hello_interval_ms/hello_max/max_qr_chars`、`VisionDebouncer` 的 `stable_frames/absent_ms` 直接 `int()` 无异常保护（`heartbeat_ms` 用了 `_clamp`）；畸形配置会抛 `ValueError` 中断 `run`。建议统一 `_int_cfg(cfg,key,default,lo,hi)` 夹取并回退。
- `PROTOCOL` 说“超长不发送并记日志”，`_emit` 静默；要么实现计数/日志，要么改文档。

### R3-13/R3-14/R3-15/R3-20（P2）部署、回滚、打包

- **备份目录碰撞**：`k230_deploy.py:87` 的 `stamp` 精确到秒且无存在性检查。`TestReviewDeploy.test_bug_p2_same_second_backup_overwritten`：同一 `now="20261226-140000"` 两次 flash，第二次把第一次备份的 `V2` 覆盖成 `V3`；`r1["backup_dir"] == r2["backup_dir"]`。修法：备份目录用唯一名（递增后缀/随机）或发现已存在即拒绝/报错；rollback 只针对明确备份目录。
- **回滚不完整**：`TestReviewDeploy.test_bug_p2_rollback_leaves_new_files_and_marker`：目标原有 `main.py`，`flash(force=True)` 后 `rollback`：`main.py` 恢复 `OLD-MAIN`，但残留 `['.k230-park-manifest.json','app','main.py','park_config.json']`，marker 仍声明部署版本。修法：部署前记录“原有文件/新建文件/原 marker 是否存在”到备份元数据；rollback 删除新建文件、还原或删除 marker、清理空目录；不要只复制旧文件。
- **自动探测**：`k230_deploy.py:166-175` 遍历 `CANDIDATES` 和 `/Volumes`（名字含 `k230`/`canmv`）取 `found[0]`。`test_bug_p2_autodetect_writes_unrelated_empty_dir`：空目录 `k230_usb_disk` 被选中，`exit=0` 并写入 `['.k230-park-manifest.json','app','main.py','park_config.json']`。非空无关目录会因 stranger 无 force 被拒（探针 exit 1 FLASH_REFUSED），但空目录仍会被写入，且多候选取第一个有歧义。修法：取消按名字模糊扫描或要求显式 `--target`；确需扫描时要求目标含 marker 或交互确认；`--dry-run` 输出候选。
- **打包现状**：`pack.build` 输出 5 个部署文件 + manifest；dist zip 与 `app/` 源码 sha256 一致，无遗漏/多带。`FILES` 硬编码是设计风险（`app/` 新增模块必须同步，否则静默漏打）；`read_bundle` 必选清单缺少 `app/board_profiles.py`（生产包虽包含，但防呆不完整）；`manifest["note"]` 提 `--push-config` 而 deploy 无此参数（文案漂移）。建议改为按 allowlist 扫描 `app/*.py` 并在 `read_bundle` 必选清单补 `board_profiles.py`。
- 另：`flash` 中途失败（磁盘满/权限）无自动回滚，只在下一次手动 rollback；manifest 写入后未回读校验；`rollback` 不校验恢复文件的 sha256。属于健壮性 P2 建议。

### R3-22（P2，未证实）MicroPython 兼容性

- `app/` 源码扫描：无 `argparse`/`typing`/`f-string`/异常链/dataclass/dict 推导式/`memoryview` 新特性；仅 `tools/`（主机侧）用 `argparse`。`main.py` 的 `sys.path` 处理：`_here = os.path.dirname(os.path.abspath(__file__))`（无 `__file__` 回退 `/sdcard/app`），并追加 `_here/app`、`_here`、`/sdcard/app`、`/sdcard`，对 `/sdcard/main.py` + `/sdcard/app/park_*.py` 布局可导入（`test_app_stub` 的导入路径已过）。
- **未证实风险**：`os.path.exists` 在两处使用（`main.py:241`、`park_logic.load_config`）。上游 MicroPython 常见 port 不提供 `os.path` 模块（需 `os.stat` + try）；CanMV 的 `os` 模块内置表在本次拉取的仓库中未能确认包含 `path`。若缺失：`load_config` 的 `except` 静默回默认（丢 `zone_map`、引脚回 null），`run()` 的候选循环也会跳过；表现为 UART `disabled`、业务配置丢失。建议改用 `os.stat(path)` + `OSError` 捕获（try/except），或 `try: os.path.exists` 兼容封装；实机确认后再降级。
- `time.time()`、`bytes.decode("utf-8","ignore")`、`json.loads` 的 kwargs 行为均未在 CanMV 实机验证；无硬件无法确认。
- CanMV 调用抽查：`Sensor(...).reset()/set_framesize()/set_pixformat()/run()/snapshot()`、`img.find_qrcodes()` + `code.payload()`、`UART(id=int,...).any()/read()/write()/deinit()`、`FPIOA.set_function(...)` 与 `docs/canmv_api_facts.md` 基本一致；UART1..4 常量存在。**明确违背的只有 Display 的返回值用法（R3-01）**。`UART0/UART5` 在 main 的未使用 `_UART_IDS` 里出现，CanMV UART 常量不含它们；若配置写成 `"UART0"` 会 `hasattr` 失败并传入字符串，最终 `uart_status=error`（P2 提示：配置文件应只允许 UART1..4）。

## 已实际验证的内容

- 新增 19 个测试全部运行：`Ran 19 tests ... FAILED (failures=20)`（3 个错误引用的 `dumps_compact` 已修到 `park_proto`，重跑后 0 ERROR）；每个失败断言均带 `BUG-Px-...` 说明。
- C 参考库：既有 1034 checks 通过；新增测试编译 `esp32_ref/k230_link.c` 并用真实 `get_str` 复现 R3-05/R3-16；未见越界写（`valid_type` ≤11、`valid_json` ≤447、`parse_line` 先因 `line[len-5] != '|'` 退出后再 `memchr`，无下溢；`out` 失败不修改）。
- 正常路径：CRC 标准向量 `29b1`/空 `ffff`；golden 帧（PING/HELLO/VISION/HEARTBEAT）C/Python CRC 与 build↔parse 一致；LineReader 溢出后重新同步有效（`rx=1`）；去抖/心跳/HELLO 重试的现有 38 项逻辑测试全过。
- 部署：现有 10 项测试通过；新增临时目录复现了 symlink 写穿、备份碰撞、回滚残留、自动探测误选（真实文件读写，仅限 `tempfile` 目录，未触及工作区外真实文件）。pack 当前输出无遗漏/多带，dist 与源码一致。
- 工作区：除新增两个文件外，未改动原有文件（`git status` 仅 `?? 0.49/k230/`，因整目录未跟踪；可用文件 mtime/sha 对照）。临时探针仅写 `/tmp`。

## 无法验证项（无 K230 硬件）

- 真机 CanMV 固件上 `Display.init` 是否与仓库源码完全一致（已按官方源码/文档推断并给出 URL，需实机确认）、真实预览显示与 `MediaDriver` 行为。
- `os.path.exists`、`time.time()`、`json.loads` 关键字参数在 CanMV MicroPython 是否可用；`Sensor(id=...)` 的真实 CSI 口效果。
- 实际 SD 卡挂载路径（`/sdcard` vs `/Volumes/CanMV`）、`main.py` 自动启动、UART 引脚电平/波特率、摄像头帧率、二维码置信度、`to_ide`、MediaManager 清理顺序实机行为。
- 未做实机烧录（遵守约束未写 flash、未改 dist），因此不声称硬件链路通过；本报告所有结论均为源码 + CPython/gcc 主机仿真。
