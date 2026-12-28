// ESP32-S3 智能公园语音桥接终端
// 语音识别模块 (Serial1, ASCII 行 "CMD:<id>") -> 播报 (DFPlayer Mini, Serial2 TX) -> OneNET HTTPS 动作。
// 由 0.47/web/voice 生成。真实语音模块型号/协议未知，本文件中的串口协议与接线均为显式假定，详见 README.md「待实测」。
#include <Arduino.h>
#include <WiFi.h>
#include <time.h>
#include <string.h>
#include "park_config.h"
#include "dfplayer.h"
#include "onenet_http.h"

#if !defined(ARDUINO_ARCH_ESP32)
#error "本工程仅支持 ESP32 Arduino 核心"
#endif

// ---------- 语音串口行缓冲（非阻塞，最长 64 字节，超长整行丢弃） ----------
static const size_t VOICE_LINE_MAX = 64;
static char g_line[VOICE_LINE_MAX + 1];
static size_t g_lineLen = 0;
static bool g_lineOverflow = false;

// ---------- 联网动作单飞标志：同一时刻只允许一个 OneNET 请求 ----------
static volatile bool g_netBusy = false;

#if PARK_WIFI_CONFIGURED
static unsigned long g_lastWifiAttempt = 0;
static bool g_wifiOnline = false;
static bool g_timeLogged = false;
#endif

static void netWorkerTask(void *arg);

// 解析 "CMD:<id>" 或 "CMD:<id>,<score>"（score 为十进制整数或小数，只校验格式不使用）。
// 成功返回 true 并写入 1..255 的命令号。
static bool parseVoiceLine(const char *s, uint8_t *outId) {
  if (strncmp(s, "CMD:", 4) != 0) return false;
  const char *p = s + 4;
  if (*p < '0' || *p > '9') return false;
  unsigned long id = 0;
  while (*p >= '0' && *p <= '9') {
    id = id * 10 + (unsigned long)(*p - '0');
    if (id > 255) return false;
    p++;
  }
  if (*p == ',') {
    p++;
    if (*p < '0' || *p > '9') return false;
    while (*p >= '0' && *p <= '9') p++;
    if (*p == '.') {
      p++;
      if (*p < '0' || *p > '9') return false;
      while (*p >= '0' && *p <= '9') p++;
    }
  }
  if (*p != '\0') return false;
  if (id == 0) return false;
  *outId = (uint8_t)id;
  return true;
}

static const ParkCommandDef *findCommand(uint8_t id) {
  for (uint16_t i = 0; i < PARK_COMMAND_COUNT; i++) {
    if (PARK_COMMANDS[i].id == id) return &PARK_COMMANDS[i];
  }
  return nullptr;
}

static void printBodySnippet(const String &body) {
  const size_t maxLen = 160;
  char buf[maxLen + 1];
  size_t n = body.length();
  if (n > maxLen) n = maxLen;
  for (size_t i = 0; i < n; i++) {
    const char c = body[i];
    buf[i] = (c == '\n' || c == '\r' || c == '\t') ? ' ' : c;
  }
  buf[n] = '\0';
  Serial.printf("body=%s%s\n", buf, body.length() > maxLen ? "..." : "");
}

static void logNetResult(const char *what, OneNetOutcome outcome, int status, const String &resp) {
  if (outcome == ONENET_NOT_CONFIGURED) {
    Serial.println("[NET] OneNET 未配置，跳过联网动作");
  } else if (outcome == ONENET_OK) {
    Serial.printf("[NET] %s ok http=%d ", what, status);
    printBodySnippet(resp);
  } else if (outcome == ONENET_HTTP_FAILED) {
    Serial.printf("[NET] %s 失败 http=%d ", what, status);
    printBodySnippet(resp);
  } else {
    Serial.printf("[NET] %s 跳过：%s\n", what, onenetOutcomeText(outcome));
  }
}

// 执行命令携带的动作并打印结果；不抛异常，失败只记录日志。
static void runNetworkAction(const ParkCommandDef *cmd) {
  char body[256];
  String resp;
  int status = 0;
  OneNetOutcome outcome;

  if (cmd->action == PARK_ACTION_SERVICE) {
    snprintf(body, sizeof(body),
             "{\"product_id\":\"%s\",\"device_name\":\"%s\",\"identifier\":\"%s\",\"params\":{}}",
             PARK_ONENET_PRODUCT_ID, PARK_ONENET_DEVICE_NAME, cmd->target);
    outcome = onenetPostJson("/thingmodel/call-service", body, &status, &resp);
    logNetResult(cmd->target, outcome, status, resp);
  } else if (cmd->action == PARK_ACTION_DESIRED) {
    char valueText[24];
    if (cmd->isInt) {
      snprintf(valueText, sizeof(valueText), "%ld", (long)cmd->value);
    } else {
      snprintf(valueText, sizeof(valueText), "%g", (double)cmd->value);
    }
    snprintf(body, sizeof(body),
             "{\"product_id\":\"%s\",\"device_name\":\"%s\",\"params\":{\"%s\":%s}}",
             PARK_ONENET_PRODUCT_ID, PARK_ONENET_DEVICE_NAME, cmd->target, valueText);
    char what[64];
    snprintf(what, sizeof(what), "desired %s=%s", cmd->target, valueText);
    outcome = onenetPostJson("/thingmodel/set-device-desired-property", body, &status, &resp);
    logNetResult(what, outcome, status, resp);
  }
}

// 联网动作在独立任务里执行（12 KB 栈，避免 TLS 握手压垮 loopTask 的 8 KB 栈）；不阻塞语音行读取。
static void netWorkerTask(void *arg) {
  const ParkCommandDef *cmd = (const ParkCommandDef *)arg;
  if (cmd != nullptr) runNetworkAction(cmd);
  g_netBusy = false;
  vTaskDelete(nullptr);
}

static void startNetworkAction(const ParkCommandDef *cmd) {
  if (!onenetConfigured()) {
    Serial.println("[NET] OneNET 未配置，跳过联网动作");
    return;
  }
  if (g_netBusy) {
    Serial.println("[NET] 上一个联网动作仍在执行，忽略本次动作");
    return;
  }
  g_netBusy = true;
  if (xTaskCreatePinnedToCore(netWorkerTask, "onenet", 12288, (void *)cmd, 1, nullptr, 1) != pdPASS) {
    g_netBusy = false;
    Serial.println("[NET] 创建联网任务失败");
  }
}

// 处理一条已去空白的命令行。
static void handleVoiceLine(const char *line) {
  uint8_t id = 0;
  if (!parseVoiceLine(line, &id)) {
    Serial.printf("[VOICE] warn: 无法解析的行（%u 字节），已忽略\n", (unsigned)strlen(line));
    return;
  }
  const ParkCommandDef *cmd = findCommand(id);
  if (cmd == nullptr) {
    Serial.printf("[VOICE] warn: 未知命令号 id=%u\n", (unsigned)id);
    return;
  }
  Serial.printf("[VOICE] id=%u phrase=%s reply=%s\n", (unsigned)cmd->id, cmd->phrase, cmd->reply);
  if (cmd->replyTrack > 0) {
    dfpPlayTrack(cmd->replyTrack);
    Serial.printf("[MP3] reply track=%u\n", (unsigned)cmd->replyTrack);
  }
  if (cmd->action == PARK_ACTION_NONE) return;
  startNetworkAction(cmd);
}

// 一行结束：超长则整行丢弃并告警，否则去首尾空白后交给 handleVoiceLine。
static void finishVoiceLine() {
  if (g_lineOverflow) {
    Serial.printf("[VOICE] warn: 行超过 %u 字节，已丢弃\n", (unsigned)VOICE_LINE_MAX);
    g_lineOverflow = false;
    g_lineLen = 0;
    return;
  }
  g_line[g_lineLen] = '\0';
  g_lineLen = 0;
  char *s = g_line;
  while (*s == ' ' || *s == '\t') s++;
  size_t n = strlen(s);
  while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t')) s[--n] = '\0';
  if (n == 0) return;
  handleVoiceLine(s);
}

static void pollVoiceUart() {
  while (Serial1.available() > 0) {
    const int c = Serial1.read();
    if (c < 0) break;
    if (c == '\n' || c == '\r') {
      finishVoiceLine();
    } else if (g_lineOverflow) {
      // 已标记超长：继续丢弃直到行结束，不写入任何字节
    } else if (c == 0) {
      // 忽略 NUL 填充字节
    } else if (g_lineLen >= VOICE_LINE_MAX) {
      g_lineOverflow = true;
    } else {
      g_line[g_lineLen++] = (char)c;
    }
  }
}

// WiFi 非阻塞保活：未连接时每 10 秒重试一次；连接/断开/对时各打印一次日志。
static void serviceWifi() {
#if PARK_WIFI_CONFIGURED
  const wl_status_t st = WiFi.status();
  if (st == WL_CONNECTED && !g_wifiOnline) {
    g_wifiOnline = true;
    Serial.printf("[WIFI] connected ip=%s\n", WiFi.localIP().toString().c_str());
  } else if (st != WL_CONNECTED && g_wifiOnline) {
    g_wifiOnline = false;
    Serial.println("[WIFI] disconnected");
  }
  if (st != WL_CONNECTED && (unsigned long)(millis() - g_lastWifiAttempt) >= 10000UL) {
    g_lastWifiAttempt = millis();
    Serial.println("[WIFI] retry connect");
    WiFi.disconnect();
    WiFi.begin(PARK_WIFI_SSID, PARK_WIFI_PASSWORD);
  }
  if (g_wifiOnline && !g_timeLogged && time(nullptr) >= 1700000000) {
    g_timeLogged = true;
    Serial.println("[TIME] NTP synced");
  }
#endif
}

void setup() {
  Serial.begin(115200);   // Serial0: USB 转串口日志口
  delay(200);
  Serial.println();
  Serial.printf("[BOOT] park=%s id=%s target=esp32s3-park\n", PARK_NAME, PARK_ID);
  Serial.printf("[BOOT] wake=%s prompts=%u commands=%u\n", PARK_WAKE_WORD,
                (unsigned)PARK_PROMPT_COUNT, (unsigned)PARK_COMMAND_COUNT);
  Serial.printf("[BOOT] wifi=%s onenet=%s\n",
                PARK_WIFI_CONFIGURED ? "configured" : "not configured",
                PARK_ONENET_CONFIGURED ? "configured" : "not configured");
  for (uint16_t i = 0; i < PARK_PROMPT_COUNT; i++) {
    Serial.printf("[PROMPT] track=%u %s\n", (unsigned)PARK_PROMPTS[i].id, PARK_PROMPTS[i].title);
  }

  // DFPlayer Mini: 音量 + 开机曲目（bootTrack 为 0 时不播）
  dfpInit(PARK_MP3_TX_PIN);
  delay(300);
  dfpSetVolume((uint8_t)PARK_MP3_VOLUME);
  Serial.printf("[MP3] volume=%u\n", (unsigned)PARK_MP3_VOLUME);
  if (PARK_BOOT_TRACK > 0) {
    dfpPlayTrack((uint16_t)PARK_BOOT_TRACK);
    Serial.printf("[MP3] boot track=%u\n", (unsigned)PARK_BOOT_TRACK);
  }

  // 语音识别模块 UART（Serial1）
  Serial1.begin(PARK_VOICE_UART_BAUD, SERIAL_8N1, PARK_VOICE_UART_RX, PARK_VOICE_UART_TX);
  Serial.printf("[VOICE] uart1 rx=%d tx=%d baud=%d\n", PARK_VOICE_UART_RX, PARK_VOICE_UART_TX, PARK_VOICE_UART_BAUD);

  // NTP: 只取 Unix 秒用于 OneNET 签名，时区偏移设 0
  configTime(0, 0, "pool.ntp.org", "ntp.aliyun.com");

#if PARK_WIFI_CONFIGURED
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(PARK_WIFI_SSID, PARK_WIFI_PASSWORD);
  g_lastWifiAttempt = millis();
  Serial.println("[WIFI] connecting...");
#else
  Serial.println("[WIFI] 未配置 SSID，跳过联网（仅本地语音播报可用）");
#endif

  Serial.printf("PARK READY park=%s commands=%u\n", PARK_NAME, (unsigned)PARK_COMMAND_COUNT);
}

void loop() {
  serviceWifi();
  pollVoiceUart();
  delay(2);
}
