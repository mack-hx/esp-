#pragma once
#include <Arduino.h>

// DFPlayer Mini (YX5200-24SS) 最小单向驱动：只通过 Serial2 TX 发 10 字节帧，不解析回包。
// 帧格式: 7E FF 06 CMD 00 00 HI LO CS EF，CS = 0 - (FF + 06 + CMD + 00 + 00 + HI + LO) 取低 8 位。
// 接线假定: ESP32-S3 的 mp3.txPin -> 模块 RX（建议串 1 kΩ）；模块 RX 与 ESP32 RX 无需相连。

// 初始化 Serial2: 9600 8N1，仅占用 TX 引脚（RX 设为 -1）。
void dfpInit(int txPin);

// 设置音量，0..30（超出会被截到 30）。
void dfpSetVolume(uint8_t volume);

// 播放 SD 卡 mp3/NNNN.mp3（track 1..2999，对应 0001.mp3 .. 2999.mp3；0 表示不播）。
void dfpPlayTrack(uint16_t track);
