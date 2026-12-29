#!/bin/bash
# 手机真机调试桥 (r3)。只依赖 HBuilderX 自带的 adb / CLI，不改 App 代码。
# 用法:
#   scripts/phone-debug.sh status [SERIAL]            手机、App 进程、前台页面、唤醒状态
#   scripts/phone-debug.sh logs [SERIAL] [LINES]      dump 已安装 App 的原生 logcat (过滤噪声到 RESULT_LOG)
#   scripts/phone-debug.sh follow [SERIAL]            实时 tail App 进程 logcat (Ctrl-C 结束)
#   scripts/phone-debug.sh shot [SERIAL] [OUT.png]    adb exec-out screencap; 锁屏时黑屏属正常
#   scripts/phone-debug.sh relaunch [SERIAL]          用 LAUNCHER intent 重启已安装的 release App
#   scripts/phone-debug.sh run [SERIAL] [SECONDS]     HBuilderX CLI 真机运行(debug 基座)并采集 JS/运行日志, 默认 120s
#   scripts/phone-debug.sh logcat [SERIAL] [SECONDS]  HBuilderX CLI logcat app-android(基座运行时日志)采集
#   scripts/phone-debug.sh install <APK> [SERIAL]     adb install -r
#   scripts/phone-debug.sh wireless <IP:PORT> [SERIAL] adb tcpip 5555 + adb connect (需同一局域网)
#   scripts/phone-debug.sh h5 [--build|--dev]         H5 构建校验 / 启动 dev server (0.0.0.0:8080)
# 环境变量: ADB, HB_CLI, PKG, RESULT_DIR
set -u
PKG="${PKG:-uni.app.UNI2A7CBA0}"
HBN="${HB_CLI:-/Volumes/Moving/apps/HBuilderX.app/Contents/MacOS/cli}"
HB_DIR="${HBN%/*/*}"
ADB="${ADB:-$(ls "$HB_DIR"/Contents/HBuilderX/plugins/launcher-tools/tools/adbs/adb "$HB_DIR"/HBuilderX/plugins/launcher-tools/tools/adbs/adb 2>/dev/null | head -1)}"
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RESULT_DIR="${RESULT_DIR:-/Volumes/Moving/work/07_AI生成文件/ESP32平衡车}"
NODE_BIN="${NODE_BIN:-/Volumes/Moving/app/node/bin}"
TS="$(date +%m%d_%H%M%S)"
LOG="$RESULT_DIR/r3_phone_${TS}.log"
# App 进程里与业务无关的图形/编解码噪声
NOISE='libEGL|EGL_|OpenGLRenderer|Gralloc|gralloc|HwBinder|hwcomposer|SurfaceFlinger|GraphicBuffer|ViewRootImpl|Choreographer|InputTransport|BLASTBuffer|RenderEngine|BufferQueue|AudioCapabilities|VideoCapabilities|cr_VAUtil|HWUI|OpenGLRenderer|AudioTrack|MediaCodec|EGL|Vulkan|vulkan'

die() { echo "ERROR: $*" >&2; exit 1; }
need_adb() {
  [ -n "${ADB:-}" ] && [ -x "$ADB" ] || die "未找到 adb (可用 ADB=/path/to/adb 指定)"
  mkdir -p "$RESULT_DIR"
}
pick_serial() { # $1=可选 SERIAL；未给则取第一台 device
  local s="${1:-}"
  if [ -z "$s" ]; then
    s="$("$ADB" devices | awk 'NR>1 && $2=="device" {print $1; exit}')"
  fi
  [ -n "$s" ] || die "没有已授权且在线的 adb 设备 (adb devices)"
  echo "$s"
}
serial_of() { # $1=可选 SERIAL 或 APK 等参数混淆时用; 打印 serial
  local s="$1"
  "$ADB" -s "$s" get-state >/dev/null 2>&1 || die "设备 $s 不在线"
  echo "$s"
}
app_pids() { "$ADB" -s "$1" shell pidof "$PKG" 2>/dev/null | tr -d '\r' | tr ' ' '\n' | grep -v '^$'; }

cmd_status() {
  need_adb; local s; s="$(pick_serial "${1:-}")" || exit 1
  echo "== device =="; "$ADB" devices -l | sed -n '1,4p'
  echo "== model/android =="; "$ADB" -s "$s" shell "getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.version.sdk" | tr -d '\r' | paste -sd' ' -
  echo "== package =="; "$ADB" -s "$s" shell "dumpsys package $PKG | grep -E 'versionName=|versionCode=|lastUpdateTime=' | head -3" | tr -d '\r'
  echo "== pid =="; local pids; pids="$(app_pids "$s" | paste -sd' ' -)"; echo "${pids:-<未运行>}"
  echo "== resumed =="; "$ADB" -s "$s" shell "dumpsys activity activities | grep -E 'ResumedActivity' | head -1" | tr -d '\r'
  echo "== power =="; "$ADB" -s "$s" shell "dumpsys power | grep -E 'mWakefulness='" | tr -d '\r'
  echo "== bluetooth =="; "$ADB" -s "$s" shell "settings get global bluetooth_on; dumpsys bluetooth_manager | grep -E 'mState: STATE_|Enabled: ' | head -2" | tr -d '\r'
}

cmd_logs() {
  need_adb; local s; s="$(pick_serial "${1:-}")" || exit 1; local lines="${2:-400}"
  local pids; pids="$(app_pids "$s" | paste -sd'|' -)"
  "$ADB" -s "$s" logcat -d -v threadtime > "$LOG.raw"
  if [ -n "$pids" ]; then
    grep -aE " (${pids}) " "$LOG.raw" | grep -avE "$NOISE" | tail -n "$lines" > "$LOG"
  else
    : > "$LOG"
  fi
  # 崩溃/ANR/蓝牙框架行, 即使进程已死也保留
  grep -aE "AndroidRuntime|FATAL EXCEPTION|ANR in $PKG|BluetoothGatt|BluetoothGattCallback|DCloud_LOG.*$PKG" "$LOG.raw" | grep -av '^$' | tail -n 60 >> "$LOG"
  echo "设备=$s pid=${pids:-<未运行>} 全量=$(wc -l < "$LOG.raw") 过滤后=$(wc -l < "$LOG")"
  echo "日志: $LOG (原始: $LOG.raw)"
  [ -s "$LOG" ] && tail -n 25 "$LOG" | cut -c1-220
}

cmd_follow() {
  need_adb; local s; s="$(pick_serial "${1:-}")" || exit 1
  local pids; pids="$(app_pids "$s" | paste -sd'|' -)"; [ -n "$pids" ] || die "$PKG 未运行, 先 relaunch"
  echo "跟踪 $s pids=$pids, Ctrl-C 结束"
  "$ADB" -s "$s" logcat -v threadtime | grep -aE " (${pids}) " | grep -avE "$NOISE"
}

cmd_shot() {
  need_adb; local s; s="$(pick_serial "${1:-}")" || exit 1; local out="${2:-$RESULT_DIR/r3_phone_${TS}.png}"
  "$ADB" -s "$s" exec-out screencap -p > "$out"
  # 全黑检测: 锁屏/息屏时截图为纯黑
  local size; size="$(stat -f%z "$out" 2>/dev/null || stat -c%s "$out")"
  echo "截图: $out ($size bytes)"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$out" <<'PY' 2>/dev/null || true
import sys
try:
    from PIL import Image
    im = Image.open(sys.argv[1]).convert('RGB')
    ext = im.getextrema()
    print("全黑(锁屏/息屏)" if all(hi == 0 for _, hi in ext) else "非黑, 可见界面")
except Exception as e:
    pass
PY
  fi
}

cmd_relaunch() {
  need_adb; local s; s="$(pick_serial "${1:-}")" || exit 1
  local comp; comp="$("$ADB" -s "$s" shell "cmd package resolve-activity --brief -c android.intent.category.LAUNCHER $PKG" | tr -d '\r' | tail -1)"
  [ -n "$comp" ] || die "无法解析 LAUNCHER intent"
  "$ADB" -s "$s" shell am force-stop "$PKG"
  sleep 1
  "$ADB" -s "$s" shell am start -n "$comp" | tr -d '\r'
  sleep 4
  echo "component=$comp pid=$(app_pids "$s" | paste -sd' ' -)"
  "$ADB" -s "$s" shell "dumpsys activity activities | grep -E 'ResumedActivity' | head -1" | tr -d '\r'
}

cmd_run() {
  need_adb; local s; s="$(pick_serial "${1:-}")" || exit 1; local secs="${2:-120}"
  [ -x "$HBN" ] || die "未找到 HBuilderX CLI: $HBN"
  local out="$RESULT_DIR/r3_phone_run_${TS}.log"
  echo "HBuilderX CLI 真机运行: project=$APP_DIR device=$s 采集=${secs}s"
  echo "日志: $out"
  "$HBN" launch app-android --project "$APP_DIR" --deviceId "$s" --native-log true > "$out" 2>&1 &
  local pid=$!
  local waited=0 rc=143
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt "$secs" ]; do sleep 1; waited=$((waited + 1)); done
  if kill -0 "$pid" 2>/dev/null; then
    pkill -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  else
    wait "$pid"; rc=$?
  fi
  echo "CLI 退出码=$rc (143=按计划超时结束)"
  echo "--- 末尾 40 行 ---"; tail -n 40 "$out" | cut -c1-240
}

cmd_install() {
  need_adb; local apk="${1:-}"; [ -f "$apk" ] || die "APK 不存在: $apk"; local s; s="$(pick_serial "${2:-}")" || exit 1
  "$ADB" -s "$s" install -r "$apk"
}

cmd_logcat() {
  need_adb; local s; s="$(pick_serial "${1:-}")" || exit 1; local secs="${2:-30}"
  [ -x "$HBN" ] || die "未找到 HBuilderX CLI: $HBN"
  local out="$RESULT_DIR/r3_phone_clilog_${TS}.log"
  echo "HBuilderX CLI logcat app-android: project=$APP_DIR device=$s 采集=${secs}s"
  echo "日志: $out"
  "$HBN" logcat app-android --project "$APP_DIR" --deviceId "$s" > "$out" 2>&1 &
  local pid=$!
  local waited=0 rc=143
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt "$secs" ]; do sleep 1; waited=$((waited + 1)); done
  if kill -0 "$pid" 2>/dev/null; then
    pkill -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  else
    wait "$pid"; rc=$?
  fi
  echo "CLI 退出码=$rc 行数=$(wc -l < "$out" | tr -d ' ')"
  tail -n 40 "$out" | cut -c1-240
}

cmd_wireless() {
  need_adb; local addr="${1:-}"; [ -n "$addr" ] || die "用法: wireless <IP:PORT> [SERIAL]"; local s; s="$(pick_serial "${2:-}")" || exit 1
  "$ADB" -s "$s" tcpip 5555 && sleep 2 && "$ADB" connect "$addr"
}

cmd_h5() {
  local mode="${1:---build}"
  cd "$APP_DIR" || die "no app dir"
  export PATH="$NODE_BIN:$PATH"
  case "$mode" in
    --build) npm run build:h5; echo "产物: $APP_DIR/dist/build/h5" ;;
    --dev)   npm run dev:h5 -- --host 0.0.0.0 ;;
    *) die "用法: h5 [--build|--dev]" ;;
  esac
}

case "${1:-}" in
  status)   shift; cmd_status "${1:-}" ;;
  logs)     shift; cmd_logs "${1:-}" "${2:-400}" ;;
  follow)   shift; cmd_follow "${1:-}" ;;
  shot)     shift; cmd_shot "${1:-}" "${2:-}" ;;
  relaunch) shift; cmd_relaunch "${1:-}" ;;
  run)      shift; cmd_run "${1:-}" "${2:-120}" ;;
  logcat)   shift; cmd_logcat "${1:-}" "${2:-30}" ;;
  install)  shift; cmd_install "${1:-}" "${2:-}" ;;
  wireless) shift; cmd_wireless "${1:-}" "${2:-}" ;;
  h5)       shift; cmd_h5 "${1:---build}" ;;
  *) sed -n '2,16p' "$0"; exit 1 ;;
esac
