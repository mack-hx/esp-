/*
 * 主机端接收演示：stdin 的字节流按 ESP32 参考解析器逐字节喂入，
 * 每个合法帧打印一行 RX，结束时打印 SUMMARY。仅用于主机互通验证，不参与固件构建。
 *
 * 输出格式：
 *   RX seq=<n> type=<type> json=<json>
 *   SUMMARY good=<n> bad=<n>
 * 退出码：0 = good>0 且 bad==0；1 = 否则。
 */
#include <stdio.h>
#include <stdint.h>
#include "k230_link.h"

int main(void)
{
    k230_parser_t p;
    k230_frame_t f;
    uint8_t buf[256];
    size_t n;
    int rc;

    k230_parser_init(&p);
    while ((n = fread(buf, 1, sizeof(buf), stdin)) > 0) {
        for (size_t i = 0; i < n; i++) {
            rc = k230_parser_feed(&p, buf[i], &f);
            if (rc == 1) {
                printf("RX seq=%lu type=%s json=%s\n", (unsigned long)f.seq, f.type, f.json);
            } else if (rc == -1) {
                printf("BAD\n");
            }
        }
    }
    printf("SUMMARY good=%lu bad=%lu\n", (unsigned long)p.good_frames, (unsigned long)p.bad_frames);
    return (p.good_frames > 0 && p.bad_frames == 0) ? 0 : 1;
}
