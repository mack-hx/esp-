#!/usr/bin/env bash
# r5 烧录与串口工具: 预检 / 构建 / 受控烧录 / 原始串口抓取 / 等设备。
# 只烧明确交接并给出固件 sha256 的版本; 直接调用 esptool 按分区表显式偏移写入, 应用按 256KB 对齐分块重试, 不做 erase_flash, 不写 NVS/storage。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MAIN_CAR="$ROOT/0.47/main_car"
PY="${R5_PYTHON:-/usr/bin/python3}"
STAMP="$(date +%Y%m%d_%H%M%S)_$$"
NO_DEVICE_RC=3
REFUSE_RC=4
ESPTOOL_PY="${R5_ESPTOOL_PY:-$HOME/.platformio/penv/bin/python}"
ESPTOOL="${R5_ESPTOOL:-$HOME/.platformio/packages/tool-esptoolpy/esptool.py}"
FLASH_BAUD="${R5_FLASH_BAUD:-115200}"

# ~/.platformio/packages 是符号链接时, PlatformIO 记录的 FRAMEWORK_DIR 与 CMake 解析出的 IDF_PATH 前缀不一致,
# 干净构建会因同名源文件(efuse: esp32s3/esp_efuse_fields.c 与 src/esp_efuse_fields.c)映射到同一 .o 而失败。
# 强制使用解析后的真实 packages 路径; 未设置时自动推导。
if [ -z "${PLATFORMIO_PACKAGES_DIR:-}" ] && [ -L "$HOME/.platformio/packages" ]; then
  PLATFORMIO_PACKAGES_DIR="$(cd "$HOME/.platformio/packages" && pwd -P)"
  export PLATFORMIO_PACKAGES_DIR
fi

die() { echo "r5: $*" >&2; exit 1; }

usbmodem_ports() { ls /dev/cu.usbmodem* 2>/dev/null || true; }

pick_port() {  # $1 = explicit port (may be empty); 自动只在恰好一个候选时选择
  local explicit="${1:-}" list n
  if [ -n "$explicit" ]; then echo "$explicit"; return 0; fi
  list="$(usbmodem_ports)"
  if [ -z "$list" ]; then return 1; fi
  n="$(printf '%s\n' "$list" | wc -l | tr -d ' ')"
  if [ "$n" -eq 1 ]; then printf '%s\n' "$list"; return 0; fi
  echo "r5: 发现多个 usbmodem 候选, 必须用 --port 明确指定: $list" >&2
  return 2
}

sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }

new_evidence_dir() { echo "$ROOT/0.47/evidence/r5_${1}_${STAMP}"; }

# $1=project $2=显式 env(可空); 成功时 stdout 输出唯一/指定的 env 名
resolve_env() {
  local project="$1" env="${2:-}" envs count
  envs="$(sed -n -E 's/^[[:space:]]*\[env:([^]]+)\].*$/\1/p' "$project/platformio.ini" | tr -d '\r' | sed -E 's/[[:space:]]+$//')"
  if [ -n "$env" ]; then
    printf '%s\n' "$envs" | grep -Fxq -- "$env" || return 1
  else
    count="$(printf '%s\n' "$envs" | grep -c . || true)"
    [ "$count" -eq 1 ] || return 1
    env="$envs"
  fi
  printf '%s\n' "$env" | grep -Eq '^[A-Za-z0-9_.-]+$' || return 1
  echo "$env"
}

usage() {
  cat <<'EOF'
用法: scripts/r5_board.sh <命令> [选项]
  ports                         列出 usbmodem 候选与全部 /dev/cu.*
  preflight [--evidence DIR]    工具链/设备/构建产物哈希预检 (追加写入 preflight.log)
  build [--evidence DIR]        在 0.47/main_car 运行 pio run 并记录日志与产物哈希
  build --clean [--evidence DIR] 先 pio run -t clean 再全量重编 (验证头文件/组件引用)
  snapshot [--evidence DIR] [--project DIR] [--env ENV]
                                把当前 .pio/build 镜像+elf 拷贝到 <证据>/release_<sha8>/, 写 MANIFEST.sha256/SOURCES.sha256, 不覆盖已有目录
  restore --release DIR [--project DIR] [--env ENV] [--evidence DIR]
                                校验 release/MANIFEST.sha256 后把冻结 *.bin 恢复进 .pio/build/<env> 并逐文件复核哈希
  flash --expect-sha256 HASH [--port PORT] [--project DIR] [--env ENV] [--evidence DIR]
                                仅当唯一设备在位、firmware.bin 哈希匹配、无更新构建输入时上传;
                                自动识别单一 [env:]; 直接用 esptool 写 bootloader@0x0/partitions@0x8000/ota_data@0x16000/firmware@0x20000,
                                应用按 0x40000 对齐分块逐块重试, 前后比对镜像清单 (不再用 pio upload 默认偏移)
                                (默认工程 0.47/main_car; 语音等其他 PlatformIO 工程用 --project)
  monitor [--port PORT] [--baud 230400] [--seconds N] [--evidence DIR] [--tag NAME] [--grep REGEX]
                                原始串口抓取, 默认一直抓到 Ctrl-C; 证据 .log + .json, 文件名唯一不覆盖
  wait-device [--timeout SEC]   等待 /dev/cu.usbmodem* 出现; 0=一直等; 超时退出码 3
EOF
}

cmd_ports() {
  echo "[usbmodem 候选]"; usbmodem_ports
  echo "[全部 /dev/cu.*]"; ls /dev/cu.* 2>/dev/null || true
  [ -n "$(usbmodem_ports)" ] && return 0 || return "$NO_DEVICE_RC"
}

cmd_preflight() {
  local edir=""
  while [ $# -gt 0 ]; do case "$1" in
    --evidence) [ $# -ge 2 ] || die "preflight: --evidence 缺少参数"; edir="$2"; shift 2;;
    *) die "preflight: 未知参数 $1";; esac; done
  edir="${edir:-$(new_evidence_dir preflight)}"
  mkdir -p "$edir" || die "preflight: 无法创建证据目录 $edir"
  local log="$edir/preflight.log"
  {
    echo "== r5 preflight $(date '+%F %T %Z') =="
    echo "[host] $(uname -sm)"
    echo "[pio] $(command -v pio || echo MISSING) $(pio --version 2>&1 | head -1)"
    echo "[esptool] $("$HOME/.platformio/penv/bin/python" "$HOME/.platformio/packages/tool-esptoolpy/esptool.py" version 2>&1 | head -1)"
    echo "[pyserial] $("$PY" -c 'import serial; print(serial.__version__)' 2>&1)"
    echo "[usbmodem 候选]"; local c; c="$(usbmodem_ports)"; [ -n "$c" ] && echo "$c" || echo "(none)"
    echo "[pio device list]"; pio device list 2>&1
    echo "[USB 串口类设备匹配]"; system_profiler SPUSBDataType 2>/dev/null | grep -iE "serial|uart|cp210|ch34|esp32|usbmodem|jtag|ftdi" || echo "(none)"
    echo "[构建产物]"
    for f in firmware.bin bootloader.bin partitions.bin ota_data_initial.bin; do
      local p="$MAIN_CAR/.pio/build/esp32-s3-devkitc-1/$f"
      if [ -f "$p" ]; then echo "$f size=$(stat -f %z "$p") mtime=$(stat -f '%Sm' -t '%F %T' "$p") sha256=$(sha256_of "$p")"; else echo "$f MISSING"; fi
    done
    echo "[最新源文件 mtime 前 5]"
    find "$MAIN_CAR/main" "$MAIN_CAR/hardware" "$MAIN_CAR/user" -type f \( -name '*.c' -o -name '*.h' \) -exec stat -f '%Sm %N' -t '%F %T' {} \; 2>/dev/null | sort -r | head -5
    echo "[结论]"
    if [ -n "$c" ]; then echo "DEVICE_PRESENT $(printf '%s' "$c" | tr '\n' ' ')"; else echo "NO_DEVICE: /dev/cu.usbmodem* 不存在, 不能烧录/读串口"; fi
    if [ -f "$MAIN_CAR/.pio/build/esp32-s3-devkitc-1/firmware.bin" ]; then echo "ARTIFACT_PRESENT"; else echo "ARTIFACT_MISSING"; fi
  } 2>&1 | tee -a "$log"
  echo "preflight log: $log"
  if [ -z "$(usbmodem_ports)" ]; then return "$NO_DEVICE_RC"; fi
  return 0
}

cmd_build() {
  local edir="" clean="0"
  while [ $# -gt 0 ]; do case "$1" in
    --evidence) [ $# -ge 2 ] || die "build: --evidence 缺少参数"; edir="$2"; shift 2;;
    --clean) clean="1"; shift;;
    *) die "build: 未知参数 $1";; esac; done
  edir="${edir:-$(new_evidence_dir build)}"
  mkdir -p "$edir" || die "build: 无法创建证据目录 $edir"
  local log="$edir/build.log" rc
  echo "== r5 build $(date '+%F %T %Z') pio run clean=$clean (cwd=$MAIN_CAR) ==" | tee -a "$log"
  echo "PLATFORMIO_PACKAGES_DIR=${PLATFORMIO_PACKAGES_DIR:-<default>}" | tee -a "$log"
  if [ "$clean" = "1" ]; then
    ( cd "$MAIN_CAR" && pio run -t clean ) 2>&1 | tee -a "$log"
    rc=${PIPESTATUS[0]}
    echo "clean_rc=$rc" | tee -a "$log"
    [ "$rc" -eq 0 ] || return "$rc"
  fi
  ( cd "$MAIN_CAR" && pio run ) 2>&1 | tee -a "$log"
  rc=${PIPESTATUS[0]}
  echo "build_rc=$rc" | tee -a "$log"
  local b="$MAIN_CAR/.pio/build/esp32-s3-devkitc-1"
  if [ "$rc" -eq 0 ] && [ -f "$b/firmware.bin" ]; then
    echo "firmware.bin size=$(stat -f %z "$b/firmware.bin") mtime=$(stat -f '%Sm' -t '%F %T' "$b/firmware.bin") sha256=$(sha256_of "$b/firmware.bin")" | tee -a "$log"
  fi
  echo "build log: $log"
  return "$rc"
}

# 解析冻结分区表: 只允许 ota_0 从 0x20000 开始且固件不超过其容量
check_partition_table() {  # $1 partitions.bin, $2 firmware size
  "$PY" - "$1" "$2" <<'PY'
import sys, struct
path, fw = sys.argv[1], int(sys.argv[2])
try:
    d = open(path, 'rb').read()
except OSError as e:
    print("PARTITION_FAIL 无法读取分区表: %s" % e); sys.exit(1)
found = []
for i in range(0, len(d) - 31, 32):
    e = d[i:i+32]
    if e[:2] != b'\xaa\x50': break
    typ, sub = e[2], e[3]
    off, size = struct.unpack_from('<II', e, 4)
    label = e[12:28].split(b'\0')[0].decode('ascii', 'replace')
    found.append((label, typ, sub, off, size))
ota = [x for x in found if x[1] == 0 and x[2] == 0x10]
if len(ota) != 1:
    print("PARTITION_FAIL ota_0 条目数=%d" % len(ota)); sys.exit(1)
label, typ, sub, off, size = ota[0]
if off != 0x20000:
    print("PARTITION_FAIL ota_0 offset=0x%x != 0x20000" % off); sys.exit(1)
if fw <= 0 or fw > size or size > 0x380000:
    print("PARTITION_FAIL fw_size=%d ota_0_size=0x%x (要求 0<fw<=size<=0x380000)" % (fw, size)); sys.exit(1)
print("PARTITION_OK ota_0=%s offset=0x%x size=0x%x fw_size=%d" % (label, off, size, fw))
PY
}

cmd_flash() {
  local edir="" port="" expect="" project="$MAIN_CAR" env="" release="" full="0"
  while [ $# -gt 0 ]; do case "$1" in
    --evidence|--port|--expect-sha256|--release)
      [ $# -ge 2 ] || die "flash: $1 缺少参数"
      case "$1" in --evidence) edir="$2";; --port) port="$2";; --expect-sha256) expect="$2";; --release) release="$2";; esac
      shift 2;;
    --full-recovery) full="1"; shift;;
    *) die "flash: 未知参数 $1 (常规只写 app；全量恢复显式加 --full-recovery)";; esac; done
  [ -n "$expect" ] || die "flash: 必须带 --expect-sha256 <交接固件哈希>, 拒绝无确认烧录"
  [ -n "$release" ] || die "flash: 必须带 --release DIR (由 snapshot 生成的冻结包), 拒绝直接刷 live .pio/build"
  [ -d "$release" ] && [ -f "$release/MANIFEST.sha256" ] || die "flash: $release 不是含 MANIFEST.sha256 的冻结目录"
  release="$(cd "$release" && pwd -P)" || die "flash: 无法解析冻结目录 $release"
  expect="$(printf '%s' "$expect" | tr 'A-F' 'a-f')"
  printf '%s' "$expect" | grep -Eq '^[0-9a-f]{64}$' || die "flash: --expect-sha256 不是 64 位十六进制 sha256"
  edir="${edir:-$(new_evidence_dir flash)}"
  mkdir -p "$edir" || die "flash: 无法创建证据目录 $edir"
  local log="$edir/flash.log" rc
  if [ -e "$log" ] && [ ! -f "$log" ]; then die "flash: 证据日志 $log 不是普通文件, 拒绝在上传前继续"; fi
  if ! ( : >> "$log" ) 2>/dev/null; then die "flash: 无法写证据日志 $log, 拒绝上传"; fi
  say() { if ! printf '%s\n' "$*" | tee -a "$log"; then echo "r5: LOG_FAIL: 无法追加 $log" >&2; return 5; fi; }
  run_logged() {  # $1=outfile, 其余=命令; 原始输出追加到证据日志, 追加失败返回 90
    local out="$1"; shift
    "$@" >"$out" 2>&1; local r=$?
    if ! cat "$out" >> "$log"; then echo "r5: LOG_FAIL: 无法追加 $log" >&2; return 90; fi
    return "$r"
  }
  is_transient() {
    grep -Eqi 'Errno 6|could not open port|No such file or directory|Device not configured|Timed out waiting for packet|Invalid head of packet|Packet content transfer stopped|Failed to connect|Device is not in download mode' "$1"
  }
  extract_mac() { grep -Eo '([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}' "$1" | head -1 | tr 'A-F' 'a-f'; }

  say "== r5 flash $(date '+%F %T %Z') mode=$([ "$full" -eq 1 ] && echo full-recovery || echo app-only) =="
  say "release=$release expected_sha256=$expect"

  # 1) 先锁冻结包: 结构校验 + 全清单逐文件 sha256 + 实际内容复制进本次证据锁目录
  if ! validate_release_manifest "$release"; then
    say "REFUSED rc=$REFUSE_RC: 冻结包清单结构不合法(必需镜像未全覆盖/重复/未知项/文件缺失), 未上传"; return "$REFUSE_RC"
  fi
  local mout="$edir/manifest_check.txt" mrc
  ( cd "$release" && shasum -a 256 -c MANIFEST.sha256 ) >"$mout" 2>&1; mrc=$?
  if ! cat "$mout" >> "$log"; then say "REFUSED rc=$REFUSE_RC: 无法写入清单校验输出"; return "$REFUSE_RC"; fi
  if [ "$mrc" -ne 0 ]; then say "REFUSED rc=$REFUSE_RC: 冻结包 MANIFEST.sha256 逐文件校验失败, 未上传"; return "$REFUSE_RC"; fi
  local mf_fw; mf_fw="$(awk '$2=="firmware.bin"{print $1}' "$release/MANIFEST.sha256")"
  if [ "$mf_fw" != "$expect" ]; then say "REFUSED rc=$REFUSE_RC: 交接哈希 $expect 与冻结清单 firmware.bin $mf_fw 不一致"; return "$REFUSE_RC"; fi
  say "MANIFEST_OK: 全清单逐文件校验通过, firmware.bin=$mf_fw"

  local lock; lock="$(mktemp -d "$edir/flash_lock.XXXXXX")" || { say "REFUSED rc=$REFUSE_RC: 无法创建锁目录"; return "$REFUSE_RC"; }
  local -a lockfiles=(firmware.bin partitions.bin)
  [ "$full" -eq 1 ] && lockfiles+=(bootloader.bin ota_data_initial.bin)
  local f want got
  for f in "${lockfiles[@]}"; do
    if ! cp "$release/$f" "$lock/$f"; then say "REFUSED rc=$REFUSE_RC: 锁冻结文件 $f 失败, 未上传"; return "$REFUSE_RC"; fi
    want="$(awk -v n="$f" '$2==n{print $1}' "$release/MANIFEST.sha256")"
    if ! got="$(sha256_of "$lock/$f")"; then say "REFUSED rc=$REFUSE_RC: HASH_FAIL 锁定副本 $f sha256 计算失败"; return "$REFUSE_RC"; fi
    if [ "$got" != "$want" ]; then say "REFUSED rc=$REFUSE_RC: 锁定副本 $f 哈希 $got != 清单 $want"; return "$REFUSE_RC"; fi
    say "LOCK_OK $f sha256=$got"
  done
  local fw="$lock/firmware.bin" pt="$lock/partitions.bin" actual fw_size
  if ! actual="$(sha256_of "$fw")"; then say "REFUSED rc=$REFUSE_RC: HASH_FAIL 锁定 firmware.bin SHA 计算失败"; return "$REFUSE_RC"; fi
  if [ "$actual" != "$expect" ]; then say "REFUSED rc=$REFUSE_RC: 锁定 firmware.bin sha256 $actual 与交接哈希不一致"; return "$REFUSE_RC"; fi
  fw_size="$(stat -f %z "$fw")"
  if [ -z "$fw_size" ] || [ "$fw_size" -le 0 ] || [ "$fw_size" -gt 3670016 ]; then
    say "REFUSED rc=$REFUSE_RC: firmware.bin 尺寸 ${fw_size:-未知} 超出 ota_0 上限 0x380000(3670016)"; return "$REFUSE_RC"
  fi
  local pout prc
  pout="$(check_partition_table "$pt" "$fw_size" 2>&1)"; prc=$?
  say "$pout"
  if [ "$prc" -ne 0 ]; then say "REFUSED rc=$REFUSE_RC: 冻结 partitions.bin 校验失败(ota_0 偏移/容量不符)"; return "$REFUSE_RC"; fi

  # 2) 分块重拼后必须仍等于交接触发哈希 (切块、重拼、哈希任一失败都拒绝)
  local cdir; cdir="$(mktemp -d "$edir/fw_chunks.XXXXXX")" || { say "REFUSED rc=$REFUSE_RC: 无法创建分块目录"; return "$REFUSE_RC"; }
  if ! split -b 262144 "$fw" "$cdir/fw_"; then say "REFUSED rc=$REFUSE_RC: split 分块失败"; return "$REFUSE_RC"; fi
  local -a chunks=(); local cf
  for cf in "$cdir"/fw_*; do [ -f "$cf" ] && chunks+=("$cf"); done
  if [ "${#chunks[@]}" -lt 1 ] || [ "${#chunks[@]}" -gt 14 ]; then say "REFUSED rc=$REFUSE_RC: 分块数 ${#chunks[@]} 不在 1..14"; return "$REFUSE_RC"; fi
  local rehash
  if ! rehash="$(cat "${chunks[@]}" | shasum -a 256 | awk '{print $1}')"; then say "REFUSED rc=$REFUSE_RC: HASH_FAIL 分块重拼 SHA 计算失败"; return "$REFUSE_RC"; fi
  if [ "$rehash" != "$expect" ]; then say "REFUSED rc=$REFUSE_RC: 分块重拼 sha256 $rehash != 交接哈希 $expect"; return "$REFUSE_RC"; fi
  say "CHUNK_REASSEMBLY_OK chunks=${#chunks[@]} size=$fw_size sha256=$rehash"

  # 3) 设备与 esptool 可用性
  local p pick_rc py="$ESPTOOL_PY" espt="$ESPTOOL"
  p="$(pick_port "$port")"; pick_rc=$?
  if [ "$pick_rc" -ne 0 ] || [ -z "$p" ] || [ ! -c "$p" ]; then
    say "REFUSED rc=$NO_DEVICE_RC: 没有唯一的可用字符设备串口 (显式 --port=${port:-无}, 自动候选=/dev/cu.usbmodem*), 未执行任何上传"
    return "$NO_DEVICE_RC"
  fi
  if [ ! -x "$py" ] || [ ! -f "$espt" ]; then say "REFUSED rc=$REFUSE_RC: 未找到 esptool ($py / $espt), 未上传"; return "$REFUSE_RC"; fi
  say "port=$p baud=$FLASH_BAUD mode=$([ "$full" -eq 1 ] && echo full-recovery || echo app-only)"
  say "offsets: app=0x20000 chunks=${#chunks[@]}x<=0x40000; full-recovery-only: bootloader=0x0 partitions=0x8000 otadata=0x16000"
  say "note: 常规 flash 只写 app@0x20000 起，不写 bootloader/partitions/otadata/NVS(0x10000)/storage(0x720000); 首刷写 0x10000 覆盖 NVS 的路径已禁止"

  # 4) 锁同板身份: 初始 read_mac 记录 MAC; 每次错误重连后先 read_mac, MAC 不同即停
  local initial_mac macout="$lock/board_mac_initial.txt" r
  run_logged "$macout" "$py" "$espt" --chip esp32s3 --port "$p" --baud "$FLASH_BAUD" --before default_reset --after no_reset read_mac; r=$?
  if [ "$r" -ne 0 ]; then say "REFUSED rc=$REFUSE_RC: 初始 read_mac rc=$r, 未上传"; return "$REFUSE_RC"; fi
  initial_mac="$(extract_mac "$macout")"
  if [ -z "$initial_mac" ]; then say "REFUSED rc=$REFUSE_RC: 无法从 read_mac 输出解析同板 MAC, 未上传"; return "$REFUSE_RC"; fi
  say "BOARD_MAC=$initial_mac (identity locked; 同板才允许继续)"

  reconnect_same_board() {  # $1=label $2=attempt
    local label="$1" attempt="$2" w mout m rr
    for w in $(seq 1 80); do [ -c "$p" ] && break; sleep 0.25; done
    if [ ! -c "$p" ]; then say "RECONNECT_FAIL $label attempt=$attempt: 串口 $p 未重新出现"; return 1; fi
    mout="$lock/reconnect_${label}_attempt${attempt}.txt"
    say "--- reconnect identity check $label attempt=$attempt port=$p ---"
    run_logged "$mout" "$py" "$espt" --chip esp32s3 --port "$p" --baud "$FLASH_BAUD" --before default_reset --after no_reset read_mac; rr=$?
    if [ "$rr" -ne 0 ]; then say "RECONNECT_FAIL $label attempt=$attempt: read_mac rc=$rr"; return "$rr"; fi
    m="$(extract_mac "$mout")"
    if [ -z "$m" ]; then say "RECONNECT_FAIL $label attempt=$attempt: 无法解析 MAC"; return 1; fi
    if [ "$m" != "$initial_mac" ]; then say "BOARD_IDENTITY_MISMATCH expected=$initial_mac got=$m: 重连后不是同一块板, 拒绝继续"; return 2; fi
    say "RECONNECT_OK same board mac=$m"
    return 0
  }

  write_artifact() {  # $1=addr $2=file $3=label
    local addr="$1" file="$2" label="$3" attempt=1 rr out
    while [ "$attempt" -le 5 ]; do
      out="$lock/write_${label}_attempt${attempt}.txt"
      say "--- write $label @ $addr attempt=$attempt/5 ---"
      run_logged "$out" "$py" "$espt" --chip esp32s3 --port "$p" --baud "$FLASH_BAUD" --before default_reset --after no_reset write_flash "$addr" "$file"; rr=$?
      if [ "$rr" -eq 0 ]; then say "WRITE_OK $label @ $addr attempt=$attempt"; return 0; fi
      say "write failed rc=$rr ($label @ $addr attempt=$attempt)"
      if [ "$rr" -eq 90 ]; then return 90; fi
      if ! is_transient "$out"; then say "DETERMINISTIC_FAIL $label @ $addr rc=$rr: 非串口重枚举类错误, 立即停止, 不重试"; return 1; fi
      attempt=$((attempt+1)); [ "$attempt" -le 5 ] || break
      sleep 1
      reconnect_same_board "$label" "$attempt" || return $?
    done
    say "FLASH_FAIL rc=$rr: $label @ $addr 重试 5 次仍失败"
    return 1
  }

  verify_readback() {  # $1=addr $2=file $3=label
    local addr="$1" file="$2" label="$3" len attempt=1 rr out rbfile verified
    len="$(stat -f %z "$file")"
    [ -n "$len" ] || { say "READBACK_FAIL $label: stat 失败"; return 1; }
    while [ "$attempt" -le 5 ]; do
      out="$lock/read_${label}_attempt${attempt}.txt"
      rbfile="$lock/read_${label}_attempt${attempt}.bin"
      rm -f "$rbfile"
      say "--- readback $label @ $addr len=$len attempt=$attempt/5 ---"
      run_logged "$out" "$py" "$espt" --chip esp32s3 --port "$p" --baud "$FLASH_BAUD" --before default_reset --after no_reset read_flash "$addr" "$len" "$rbfile"; rr=$?
      if [ "$rr" -ne 0 ]; then
        say "readback failed rc=$rr ($label @ $addr attempt=$attempt)"
        if [ "$rr" -eq 90 ]; then return 90; fi
        if ! is_transient "$out"; then say "DETERMINISTIC_FAIL readback $label @ $addr rc=$rr, 立即停止, 不复位"; return 1; fi
        attempt=$((attempt+1)); [ "$attempt" -le 5 ] || break
        sleep 1
        reconnect_same_board "read_${label}" "$attempt" || return $?
        continue
      fi
      if ! cmp -s "$file" "$rbfile"; then say "READBACK_MISMATCH $label @ $addr: 回读字节与冻结块不一致, 停止且不复位"; return 2; fi
      verified="$lock/verified_${label}.bin"
      cp "$rbfile" "$verified" || { say "READBACK_FAIL $label: 保存回读副本失败"; return 1; }
      if ! cmp -s "$file" "$verified"; then say "READBACK_MISMATCH $label: 回读副本校验失败, 停止且不复位"; return 2; fi
      say "READBACK_OK $label @ $addr bytes=$len"
      return 0
    done
    say "READBACK_FAIL rc=$rr: $label @ $addr 读回重试 5 次仍失败"
    return 1
  }

  # 5) 写入: 常规只写 app; --full-recovery 才写三小镜像; 逐块失败仅在换端口/重连类错误时重试且重连先核同板 MAC
  rc=0
  if [ "$full" -eq 1 ]; then
    write_artifact 0x0 "$lock/bootloader.bin" bootloader; rc=$?
    if [ "$rc" -eq 0 ]; then write_artifact 0x8000 "$lock/partitions.bin" partitions; rc=$?; fi
    if [ "$rc" -eq 0 ]; then write_artifact 0x16000 "$lock/ota_data_initial.bin" otadata; rc=$?; fi
  fi
  local idx=0 off
  if [ "$rc" -eq 0 ]; then
    for cf in "${chunks[@]}"; do
      off=$((0x20000 + idx * 0x40000))
      write_artifact "$off" "$cf" "app_$((idx+1))"; rc=$?
      if [ "$rc" -ne 0 ]; then break; fi
      idx=$((idx+1))
    done
  fi

  # 6) 回读: 所有写入段逐块 read_flash 并 cmp 冻结块; 整包回读再 cmp+sha256; 全部通过前绝不 run/复位
  if [ "$rc" -eq 0 ] && [ "$full" -eq 1 ]; then
    verify_readback 0x0 "$lock/bootloader.bin" bootloader; rc=$?
    if [ "$rc" -eq 0 ]; then verify_readback 0x8000 "$lock/partitions.bin" partitions; rc=$?; fi
    if [ "$rc" -eq 0 ]; then verify_readback 0x16000 "$lock/ota_data_initial.bin" otadata; rc=$?; fi
  fi
  if [ "$rc" -eq 0 ]; then
    idx=0
    for cf in "${chunks[@]}"; do
      off=$((0x20000 + idx * 0x40000))
      verify_readback "$off" "$cf" "app_$((idx+1))"; rc=$?
      if [ "$rc" -ne 0 ]; then break; fi
      idx=$((idx+1))
    done
  fi
  local rbfull rhash out
  if [ "$rc" -eq 0 ]; then
    rbfull="$lock/readback_app_full.bin"
    if ! : > "$rbfull"; then say "READBACK_FAIL 无法创建整包回读文件"; rc=5; fi
    idx=0
    while [ "$rc" -eq 0 ] && [ "$idx" -lt "${#chunks[@]}" ]; do
      if ! cat "$lock/verified_app_$((idx+1)).bin" >> "$rbfull"; then say "READBACK_FAIL 拼接 app 回读块失败"; rc=5; break; fi
      idx=$((idx+1))
    done
    if [ "$rc" -eq 0 ] && ! cmp -s "$fw" "$rbfull"; then say "READBACK_FULL_MISMATCH: 整包回读与冻结 firmware.bin 不一致, 停止且不复位"; rc=6; fi
    if [ "$rc" -eq 0 ]; then
      if ! rhash="$(shasum -a 256 "$rbfull" | awk '{print $1}')"; then say "HASH_FAIL: 整包回读 SHA 计算失败, 不复位"; rc=5; fi
      if [ "$rc" -eq 0 ] && [ "$rhash" != "$expect" ]; then say "READBACK_FULL_SHA_MISMATCH expected=$expect got=$rhash, 不复位"; rc=6; fi
      if [ "$rc" -eq 0 ]; then say "READBACK_FULL_OK size=$(stat -f %z "$rbfull") sha256=$rhash"; fi
    fi
  fi

  # 7) 只有回读逐字节+整包 SHA 通过才发硬复位; 之后仍需串口启动日志核对启动槽
  if [ "$rc" -eq 0 ]; then
    say "--- reset after verified readback ---"
    out="$lock/run.txt"
    run_logged "$out" "$py" "$espt" --chip esp32s3 --port "$p" --baud "$FLASH_BAUD" run; rc=$?
    if [ "$rc" -eq 0 ]; then say "FLASH_VERIFIED_OK: 写入+逐块/整包回读通过, 已发硬复位; 仍需串口启动日志核对启动槽"
    else say "READBACK_OK_RESET_FAIL rc=$rc: 写入与回读通过, 但复位命令失败; 查串口/供电后补抓启动日志"; fi
  else
    say "FLASH_ABORT rc=$rc: 未完成回读或发生确定性失败, 未执行硬复位; 不要盲刷"
  fi
  say "flash log: $log"
  return "$rc"
}

cmd_snapshot() {
  local edir="" env="" project="$MAIN_CAR"
  while [ $# -gt 0 ]; do case "$1" in
    --evidence|--project|--env) [ $# -ge 2 ] || die "snapshot: $1 缺少参数"
      case "$1" in --evidence) edir="$2";; --project) project="$2";; --env) env="$2";; esac; shift 2;;
    *) die "snapshot: 未知参数 $1";; esac; done
  [ -f "$project/platformio.ini" ] || die "snapshot: $project 不是 PlatformIO 工程"
  project="$(cd "$project" && pwd -P)" || die "snapshot: 无法解析工程目录 $project"
  env="$(resolve_env "$project" "$env")" || die "snapshot: 无法确定唯一 env, 请用 --env 指定"
  local bdir="$project/.pio/build/$env"
  local f hash short dest stage
  for f in firmware.bin bootloader.bin partitions.bin ota_data_initial.bin; do
    [ -r "$bdir/$f" ] || die "snapshot: 缺少或不可读必需镜像 $bdir/$f"
  done
  hash="$(sha256_of "$bdir/firmware.bin")"
  [ "${#hash}" -eq 64 ] || die "snapshot: 无法读取 firmware.bin 哈希"
  short="${hash:0:8}"
  edir="${edir:-$(new_evidence_dir snapshot)}"
  mkdir -p "$edir" || die "snapshot: 无法创建证据目录 $edir"
  dest="$edir/release_$short"
  [ -e "$dest" ] && die "snapshot: $dest 已存在, 拒绝覆盖冻结产物"
  stage="$edir/.release_${short}.tmp.$$"
  rm -rf "$stage"; mkdir -p "$stage" || die "snapshot: 无法创建暂存目录 $stage"
  for f in firmware.bin bootloader.bin partitions.bin ota_data_initial.bin boot_app0.bin firmware.elf; do
    if [ -e "$bdir/$f" ]; then
      if ! cp "$bdir/$f" "$stage/$f"; then rm -rf "$stage"; die "snapshot: 拷贝 $f 失败, 已清理暂存"; fi
      if ! cmp -s "$bdir/$f" "$stage/$f"; then rm -rf "$stage"; die "snapshot: $f 拷贝后与源不一致, 已清理暂存"; fi
    fi
  done
  : > "$stage/MANIFEST.sha256" || { rm -rf "$stage"; die "snapshot: 无法写 MANIFEST"; }
  for f in firmware.bin bootloader.bin partitions.bin ota_data_initial.bin boot_app0.bin firmware.elf; do
    [ -f "$stage/$f" ] && echo "$(sha256_of "$stage/$f")  $f" >> "$stage/MANIFEST.sha256"
  done
  # 源清单: 覆盖全部参与编译的源/头/配置(含既有未提交改动与新增文件), 用绝对路径便于从任意 cwd 自校验
  local src_list="$stage/.sources.list" rel
  : > "$src_list" || { rm -rf "$stage"; die "snapshot: 无法写源文件列表"; }
  for rel in main src hardware user lib include components; do
    [ -d "$project/$rel" ] && find "$project/$rel" -type f \( -name '*.c' -o -name '*.h' -o -name '*.cpp' -o -name '*.hpp' -o -name '*.S' -o -name '*.s' -o -name '*.inc' \) -print >> "$src_list" 2>/dev/null
  done
  for rel in platformio.ini partitions.csv CMakeLists.txt sdkconfig.defaults; do [ -f "$project/$rel" ] && echo "$project/$rel" >> "$src_list"; done
  for rel in "$project"/sdkconfig.*; do [ -f "$rel" ] && echo "$rel" >> "$src_list"; done
  sort -u -o "$src_list" "$src_list" 2>/dev/null || { rm -rf "$stage"; die "snapshot: 源文件列表排序失败"; }
  if [ -s "$src_list" ]; then
    : > "$stage/SOURCES.sha256" || { rm -rf "$stage"; die "snapshot: 无法写 SOURCES.sha256"; }
    while IFS= read -r rel; do
      printf '%s  %s\n' "$(sha256_of "$rel")" "$rel" >> "$stage/SOURCES.sha256" || { rm -rf "$stage"; die "snapshot: 写入 SOURCES.sha256 失败"; }
    done < "$src_list"
    rm -f "$src_list"
    ( cd "$stage" && shasum -a 256 -c SOURCES.sha256 >/dev/null 2>&1 ) || { rm -rf "$stage"; die "snapshot: SOURCES.sha256 自检失败"; }
  else
    rm -f "$src_list"
  fi
  ( cd "$stage" && shasum -a 256 -c MANIFEST.sha256 >/dev/null 2>&1 ) || { rm -rf "$stage"; die "snapshot: 暂存清单自检失败"; }
  if [ -e "$dest" ]; then rm -rf "$stage"; die "snapshot: $dest 已存在, 拒绝覆盖冻结产物"; fi
  mv "$stage" "$dest" || { rm -rf "$stage"; die "snapshot: 无法原子落盘 $dest"; }
  echo "RELEASE_DIR=$dest"
  echo "firmware.bin sha256=$hash size=$(stat -f %z "$dest/firmware.bin")"
}

# 校验冻结包清单结构: 必需镜像各恰好一条、可选镜像存在性一致、无未知项/重复项
validate_release_manifest() {
  local rel="$1" mf="$1/MANIFEST.sha256" f cnt
  [ -r "$mf" ] || return 1
  awk 'NF!=2 || length($1)!=64 || $1 !~ /^[0-9a-f]+$/ {bad=1}
       $2 !~ /^(firmware\.bin|bootloader\.bin|partitions\.bin|ota_data_initial\.bin|boot_app0\.bin|firmware\.elf)$/ {bad=1}
       END{exit bad?1:0}' "$mf" || return 1
  for f in firmware.bin bootloader.bin partitions.bin ota_data_initial.bin; do
    cnt="$(awk -v n="$f" '$2==n{c++} END{print c+0}' "$mf")"
    [ "$cnt" -eq 1 ] || return 1
    [ -f "$rel/$f" ] && [ -r "$rel/$f" ] || return 1
  done
  for f in boot_app0.bin firmware.elf; do
    cnt="$(awk -v n="$f" '$2==n{c++} END{print c+0}' "$mf")"
    [ "$cnt" -le 1 ] || return 1
    if [ -f "$rel/$f" ]; then [ "$cnt" -eq 1 ] || return 1; else [ "$cnt" -eq 0 ] || return 1; fi
  done
  return 0
}

cmd_restore() {
  local edir="" env="" project="$MAIN_CAR" release=""
  while [ $# -gt 0 ]; do case "$1" in
    --evidence|--project|--env|--release) [ $# -ge 2 ] || die "restore: $1 缺少参数"
      case "$1" in --evidence) edir="$2";; --project) project="$2";; --env) env="$2";; --release) release="$2";; esac; shift 2;;
    *) die "restore: 未知参数 $1";; esac; done
  [ -n "$release" ] || die "restore: 必须带 --release DIR"
  [ -f "$project/platformio.ini" ] || die "restore: $project 不是 PlatformIO 工程"
  project="$(cd "$project" && pwd -P)" || die "restore: 无法解析工程目录 $project"
  [ -d "$release" ] && [ -f "$release/MANIFEST.sha256" ] || die "restore: $release 不是含 MANIFEST.sha256 的冻结目录"
  edir="${edir:-$(new_evidence_dir restore)}"
  mkdir -p "$edir" || die "restore: 无法创建证据目录 $edir"
  local log="$edir/restore.log"
  if [ -e "$log" ] && [ ! -f "$log" ]; then die "restore: 证据日志 $log 不是普通文件, 拒绝恢复"; fi
  ( : >> "$log" ) 2>/dev/null || die "restore: 无法写证据日志 $log, 拒绝恢复"
  say() { if ! printf '%s\n' "$*" >> "$log"; then echo "LOG_FAIL: 无法追加 $log" >&2; return 1; fi; echo "$*"; }
  say "== r5 restore $(date '+%F %T %Z') release=$release ==" || return 1
  if ! validate_release_manifest "$release"; then
    say "REFUSED rc=$REFUSE_RC: 冻结包清单结构不合法(必需镜像未全覆盖/重复/未知项/文件缺失), 拒绝恢复" || true
    return "$REFUSE_RC"
  fi
  local vout vrc line
  vout="$( cd "$release" && shasum -a 256 -c MANIFEST.sha256 2>&1 )"; vrc=$?
  while IFS= read -r line; do say "$line" || return 1; done <<< "$vout"
  if [ "$vrc" -ne 0 ]; then say "REFUSED rc=$REFUSE_RC: 冻结目录 MANIFEST 校验失败, 拒绝恢复" || true; return "$REFUSE_RC"; fi
  env="$(resolve_env "$project" "$env")" || { say "REFUSED rc=$REFUSE_RC: 无法确定唯一 env, 请用 --env 指定" || true; return "$REFUSE_RC"; }
  local bdir="$project/.pio/build/$env"
  mkdir -p "$bdir" || die "restore: 无法创建 $bdir"
  local stage="$bdir/.r5_restore_stage.$$" backup="$bdir/.r5_restore_backup.$$"
  rm -rf "$stage" "$backup"
  mkdir -p "$stage" "$backup" || { rm -rf "$stage" "$backup"; die "restore: 无法创建暂存/备份目录"; }
  local -a files=() stale=() backed_up=() installed=()
  local h f want got
  while read -r h f; do [ -n "${f:-}" ] && files+=("$f"); done < "$release/MANIFEST.sha256"
  # 阶段1: 全部拷到暂存并核对哈希, 目标目录未动
  for f in "${files[@]}"; do
    want="$(awk -v n="$f" '$2==n{print $1}' "$release/MANIFEST.sha256" | head -1)"
    if ! cp "$release/$f" "$stage/$f"; then rm -rf "$stage" "$backup"; say "RESTORE_FAIL: 暂存拷贝 $f 失败, 目标未修改" || true; return 1; fi
    got="$(sha256_of "$stage/$f")"
    if [ "$got" != "$want" ]; then rm -rf "$stage" "$backup"; say "RESTORE_FAIL: 暂存 $f 哈希不符, 目标未修改" || true; return 1; fi
  done
  for f in boot_app0.bin firmware.elf; do
    if [ -f "$bdir/$f" ] && ! printf '%s\n' "${files[@]}" | grep -Fxq "$f"; then stale+=("$f"); fi
  done
  ( : >> "$log" ) 2>/dev/null || { rm -rf "$stage" "$backup"; echo "LOG_FAIL: 日志不可写, 拒绝提交" >&2; return 1; }
  rollback() {
    local g
    for g in ${installed[@]+"${installed[@]}"}; do rm -f "$bdir/$g"; done
    for g in ${backed_up[@]+"${backed_up[@]}"}; do [ -f "$backup/$g" ] && mv -f "$backup/$g" "$bdir/$g"; done
    rm -rf "$stage" "$backup"
  }
  # 阶段2: 目标旧文件移入备份, 暂存新文件移入目标; 任一步失败回滚
  for f in "${files[@]}" ${stale[@]+"${stale[@]}"}; do
    if [ -e "$bdir/$f" ]; then
      if ! mv "$bdir/$f" "$backup/$f"; then rollback; say "RESTORE_FAIL: 备份 $f 失败, 已回滚" || true; return 1; fi
      backed_up+=("$f")
    fi
  done
  for f in "${files[@]}"; do
    if ! mv "$stage/$f" "$bdir/$f"; then rollback; say "RESTORE_FAIL: 安装 $f 失败, 已回滚" || true; return 1; fi
    installed+=("$f")
  done
  for f in "${files[@]}"; do
    want="$(awk -v n="$f" '$2==n{print $1}' "$release/MANIFEST.sha256" | head -1)"
    got="$(sha256_of "$bdir/$f")"
    if [ "$got" != "$want" ]; then rollback; say "RESTORE_FAIL: $f 落盘后哈希 $got != 清单 $want, 已回滚" || true; return 1; fi
  done
  for f in "${files[@]}"; do
    got="$(sha256_of "$bdir/$f")"
    if ! say "restored $f sha256=$got"; then rollback; return 1; fi
  done
  for f in ${stale[@]+"${stale[@]}"}; do
    if ! say "removed stale $f (not in release)"; then rollback; return 1; fi
  done
  if ! say "RESTORE_OK env=$env build_dir=$bdir"; then rollback; return 1; fi
  rm -rf "$stage" "$backup"
  return 0
}

cmd_monitor() {
  local edir="" port="" baud="230400" secs="0" tag="serial" grep_rx=""
  while [ $# -gt 0 ]; do case "$1" in
    --evidence|--port|--baud|--seconds|--tag|--grep)
      [ $# -ge 2 ] || die "monitor: $1 缺少参数"
      case "$1" in --evidence) edir="$2";; --port) port="$2";; --baud) baud="$2";; --seconds) secs="$2";; --tag) tag="$2";; --grep) grep_rx="$2";; esac
      shift 2;;
    *) die "monitor: 未知参数 $1";; esac; done
  edir="${edir:-$(new_evidence_dir monitor)}"; mkdir -p "$edir" || die "monitor: 无法创建证据目录 $edir"
  local args=(--baud "$baud" --seconds "$secs" --out "$edir" --tag "$tag")
  [ -n "$port" ] && args+=(--port "$port")
  [ -n "$grep_rx" ] && args+=(--grep "$grep_rx")
  "$PY" "$ROOT/scripts/r5_serial_capture.py" "${args[@]}"
}

cmd_wait_device() {
  local timeout="0"
  while [ $# -gt 0 ]; do case "$1" in
    --timeout) [ $# -ge 2 ] || die "wait-device: --timeout 缺少参数"; timeout="$2"; shift 2;;
    *) die "wait-device: 未知参数 $1";; esac; done
  local start=$SECONDS found="" list n
  while :; do
    list="$(usbmodem_ports)"
    if [ -n "$list" ]; then
      n="$(printf '%s\n' "$list" | wc -l | tr -d ' ')"
      if [ "$n" -eq 1 ]; then echo "DEVICE_PRESENT $list ($(date '+%F %T'))"; return 0; fi
      echo "DEVICE_PRESENT_MULTIPLE $(printf '%s' "$list" | tr '\n' ' ') ($(date '+%F %T')) 需用 --port 明确指定"; return 2
    fi
    if [ "$timeout" -gt 0 ] && [ $((SECONDS - start)) -ge "$timeout" ]; then echo "NO_DEVICE after ${timeout}s"; return "$NO_DEVICE_RC"; fi
    sleep 2
  done
}

[ $# -ge 1 ] || { usage; exit 1; }
cmd="$1"; shift
case "$cmd" in
  ports) cmd_ports "$@";;
  preflight) cmd_preflight "$@";;
  build) cmd_build "$@";;
  flash) cmd_flash "$@";;
  snapshot) cmd_snapshot "$@";;
  restore) cmd_restore "$@";;
  monitor) cmd_monitor "$@";;
  wait-device) cmd_wait_device "$@";;
  -h|--help|help) usage;;
  *) usage; die "未知命令 $cmd";;
esac
exit $?
