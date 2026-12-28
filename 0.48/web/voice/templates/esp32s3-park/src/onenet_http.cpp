#include "onenet_http.h"
#include "park_config.h"

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <time.h>
#include <string.h>
#include <mbedtls/base64.h>
#include <mbedtls/md.h>

static const char *ONENET_API_BASE = "https://iot-api.heclouds.com";

bool onenetConfigured() {
  return PARK_ONENET_CONFIGURED != 0;
}

#if PARK_ONENET_CONFIGURED

// 按 RFC 3986 对非保留字符原样输出、其余 %XX 编码；'+' '/' '=' 都会被编码。
static void percentEncode(char *dst, size_t dstLen, const char *src) {
  static const char HEX[] = "0123456789ABCDEF";
  size_t o = 0;
  if (dstLen == 0) return;
  for (const unsigned char *p = (const unsigned char *)src; *p != 0; ++p) {
    const unsigned char c = *p;
    const bool unreserved = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                            c == '-' || c == '_' || c == '.' || c == '~';
    if (unreserved) {
      if (o + 1 >= dstLen) break;
      dst[o++] = (char)c;
    } else {
      if (o + 3 >= dstLen) break;
      dst[o++] = '%';
      dst[o++] = HEX[(c >> 4) & 0x0F];
      dst[o++] = HEX[c & 0x0F];
    }
  }
  dst[o] = '\0';
}

// 生成产品级 token。签名原文: "<et>\nsha1\n<res>\n2018-10-31"，res = "products/<productId>"。
static OneNetOutcome buildToken(char *out, size_t outLen) {
  const time_t now = time(nullptr);
  if (now < 1700000000) return ONENET_TIME_NOT_READY;   // NTP 未同步，拒绝发送无效 et

  char res[128];
  int n = snprintf(res, sizeof(res), "products/%s", PARK_ONENET_PRODUCT_ID);
  if (n < 0 || (size_t)n >= sizeof(res)) return ONENET_TOKEN_FAILED;
  const unsigned long et = (unsigned long)now + 3600UL;

  char signSource[224];
  n = snprintf(signSource, sizeof(signSource), "%lu\nsha1\n%s\n2018-10-31", et, res);
  if (n < 0 || (size_t)n >= sizeof(signSource)) return ONENET_TOKEN_FAILED;

  unsigned char keyBin[200];
  size_t keyLen = 0;
  int rc = mbedtls_base64_decode(keyBin, sizeof(keyBin), &keyLen,
                                 (const unsigned char *)PARK_ONENET_ACCESS_KEY, strlen(PARK_ONENET_ACCESS_KEY));
  if (rc != 0 || keyLen == 0) {
    Serial.printf("[NET] AccessKey base64 解码失败 rc=%d\n", rc);
    return ONENET_TOKEN_FAILED;
  }

  unsigned char hmac[20];
  rc = mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA1), keyBin, keyLen,
                       (const unsigned char *)signSource, strlen(signSource), hmac);
  if (rc != 0) {
    Serial.printf("[NET] HMAC-SHA1 失败 rc=%d\n", rc);
    return ONENET_TOKEN_FAILED;
  }

  unsigned char signB64[32];
  size_t signLen = 0;
  rc = mbedtls_base64_encode(signB64, sizeof(signB64) - 1, &signLen, hmac, sizeof(hmac));
  if (rc != 0) return ONENET_TOKEN_FAILED;
  signB64[signLen] = '\0';

  char resEnc[256];
  char signEnc[96];
  percentEncode(resEnc, sizeof(resEnc), res);
  percentEncode(signEnc, sizeof(signEnc), (const char *)signB64);
  n = snprintf(out, outLen, "version=2018-10-31&res=%s&et=%lu&method=sha1&sign=%s", resEnc, et, signEnc);
  if (n < 0 || (size_t)n >= outLen) return ONENET_TOKEN_FAILED;
  return ONENET_OK;
}

#endif  // PARK_ONENET_CONFIGURED

OneNetOutcome onenetPostJson(const char *path, const char *body, int *httpStatus, String *response) {
  if (httpStatus != nullptr) *httpStatus = 0;
  if (response != nullptr) response->clear();
#if !PARK_ONENET_CONFIGURED
  (void)path;
  (void)body;
  return ONENET_NOT_CONFIGURED;
#else
  if (path == nullptr || body == nullptr) return ONENET_HTTP_FAILED;
  if (WiFi.status() != WL_CONNECTED) return ONENET_WIFI_DOWN;

  char token[640];
  const OneNetOutcome tok = buildToken(token, sizeof(token));
  if (tok != ONENET_OK) return tok;

  WiFiClientSecure client;
  client.setInsecure();   // 不校验证书链与主机名，见 README「已知限制」

  HTTPClient http;
  http.setConnectTimeout(4000);
  http.setTimeout(4000);
  const String url = String(ONENET_API_BASE) + path;
  if (!http.begin(client, url)) return ONENET_HTTP_FAILED;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Authorization", token);
  Serial.printf("[NET] POST %s\n", path);
  const int code = http.POST((uint8_t *)body, strlen(body));
  if (code > 0) {
    if (httpStatus != nullptr) *httpStatus = code;
    if (response != nullptr) *response = http.getString();
  }
  http.end();
  if (code < 200 || code >= 300) return ONENET_HTTP_FAILED;
  return ONENET_OK;
#endif
}

const char *onenetOutcomeText(OneNetOutcome outcome) {
  switch (outcome) {
    case ONENET_OK: return "成功";
    case ONENET_NOT_CONFIGURED: return "OneNET 未配置";
    case ONENET_WIFI_DOWN: return "WiFi 未连接";
    case ONENET_TIME_NOT_READY: return "NTP 时间未同步";
    case ONENET_TOKEN_FAILED: return "Token 生成失败";
    case ONENET_HTTP_FAILED: return "HTTP 请求失败";
    default: return "未知结果";
  }
}
