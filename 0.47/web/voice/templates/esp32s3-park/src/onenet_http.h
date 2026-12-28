#pragma once
#include <Arduino.h>

// OneNET 物模型 HTTPS 调用（产品级 AccessKey 签名）。
// 生成器传入的配置不完整时，onenetConfigured() 为 false，所有调用返回 ONENET_NOT_CONFIGURED。
enum OneNetOutcome : uint8_t {
  ONENET_OK = 0,             // HTTP 2xx
  ONENET_NOT_CONFIGURED,     // productId / deviceName / productAccessKey 不完整
  ONENET_WIFI_DOWN,          // WiFi 未连接
  ONENET_TIME_NOT_READY,     // NTP 未同步（时间戳 < 1700000000）
  ONENET_TOKEN_FAILED,       // AccessKey 解码、签名或缓冲失败
  ONENET_HTTP_FAILED,        // 连接/发送失败或 HTTP 非 2xx
};

// 向 https://iot-api.heclouds.com + path 以 POST 发送 JSON。
// 参数: path 以 "/" 开头；body 为 UTF-8 JSON；httpStatus/response 可为 nullptr（response 保留原样响应体，可能较大）。
// 返回: 调用结果分类；不会在失败路径上抛异常或崩溃。
OneNetOutcome onenetPostJson(const char *path, const char *body, int *httpStatus, String *response);

// 返回结果分类的中文短说明（静态字符串）。
const char *onenetOutcomeText(OneNetOutcome outcome);

// 本固件的 OneNET 配置是否完整。
bool onenetConfigured();
