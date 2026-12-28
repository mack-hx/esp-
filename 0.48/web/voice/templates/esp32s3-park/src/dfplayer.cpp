#include "dfplayer.h"

static void dfpSend(uint8_t command, uint16_t param) {
  uint8_t frame[10];
  frame[0] = 0x7E;
  frame[1] = 0xFF;
  frame[2] = 0x06;                    // 数据长度固定为 6
  frame[3] = command;
  frame[4] = 0x00;                    // 是否需要应答: 否
  frame[5] = 0x00;
  frame[6] = (uint8_t)(param >> 8);   // 参数高字节在前
  frame[7] = (uint8_t)(param & 0xFF);
  uint16_t sum = 0;
  for (int i = 1; i <= 7; i++) sum += frame[i];
  frame[8] = (uint8_t)(0u - sum);     // 校验和 = 0 - sum(bytes 1..7) 的低 8 位
  frame[9] = 0xEF;
  Serial2.write(frame, sizeof(frame));
  Serial2.flush();
}

void dfpInit(int txPin) {
  Serial2.begin(9600, SERIAL_8N1, -1, txPin);
}

void dfpSetVolume(uint8_t volume) {
  if (volume > 30) volume = 30;
  dfpSend(0x06, volume);
}

void dfpPlayTrack(uint16_t track) {
  if (track == 0) return;
  dfpSend(0x0F, track);
}
