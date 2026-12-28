/*
 * k230_link 主机侧测试（PC，gcc/clang，C99）。
 * 编译：
 *   gcc -std=c99 -Wall -Wextra -Werror -O2 -I 0.48/k230/esp32_ref \
 *       0.48/k230/esp32_ref/k230_link.c 0.48/k230/tests/test_k230_link_pc.c \
 *       -o /tmp/k230_link_test && /tmp/k230_link_test
 * main 返回非 0 即失败。
 */
#include "k230_link.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>

static int g_checks = 0;
static int g_fails = 0;

#define CHECK(cond) do { \
    g_checks++; \
    if (!(cond)) { \
        g_fails++; \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
    } \
} while (0)

static const char *const JSON_HELLO =
    "{\"fw\":\"k230-park\",\"ver\":\"1.0.0\",\"camera\":\"ok\",\"lcd\":\"off\",\"uart\":\"ok\"}";
static const char *const JSON_VISION =
    "{\"qr\":\"PARK-A01\",\"zone\":\"rose-garden\",\"conf\":100,\"ts\":5120}";
static const char *const JSON_HEARTBEAT =
    "{\"uptime\":6000,\"fps10\":287,\"frames\":172,\"qr_seen\":true,\"rx\":1,\"bad\":0}";
static const char *const JSON_CMD = "{\"cmd\":\"ping\",\"ts\":123456}";
static const char *const JSON_PONG = "{\"ts\":123456}";

/*
 * 以固定步长喂入 n 字节；返回产出的帧总数（最多保存 max_frames 帧到 frames）。
 * step==0 视为一次喂完。bad_lines 返回返回值为 -1 的次数。
 */
static int feed_collect(k230_parser_t *p, const char *s, size_t n, size_t step,
                        k230_frame_t *frames, int max_frames, int *bad_lines)
{
    int nf = 0;
    int nb = 0;
    size_t i = 0;

    while (i < n) {
        size_t end = (step == 0) ? n : i + step;
        size_t j;
        if (end > n) {
            end = n;
        }
        for (j = i; j < end; j++) {
            k230_frame_t tmp;
            int r;
            memset(&tmp, 0, sizeof tmp);
            r = k230_parser_feed(p, (uint8_t)s[j], &tmp);
            if (r == 1) {
                if (nf < max_frames) {
                    frames[nf] = tmp;
                }
                nf++;
            } else if (r == -1) {
                nb++;
            }
        }
        i = end;
    }
    if (bad_lines != NULL) {
        *bad_lines = nb;
    }
    return nf;
}

/* 用任意字段拼一行（CRC 仅覆盖 seq|type|json），用于构造非法帧测试。 */
static size_t raw_frame(char *buf, size_t cap, const char *seq, const char *type, const char *json)
{
    char body[1024];
    int blen = snprintf(body, sizeof body, "%s|%s|%s", seq, type, json);
    uint16_t crc;
    int total;

    if (blen < 0 || (size_t)blen >= sizeof body) {
        return 0;
    }
    crc = k230_crc16((const uint8_t *)body, (size_t)blen);
    total = snprintf(buf, cap, "KV1|%s|%04x\n", body, (unsigned int)crc);
    if (total < 0 || (size_t)total >= cap) {
        return 0;
    }
    return (size_t)total;
}

/* build → 逐字节 feed 往返，并核对解析器统计。 */
static void roundtrip(uint32_t seq, const char *type, const char *json)
{
    char buf[600];
    k230_parser_t p;
    k230_frame_t f;
    size_t n;
    int bad = -1;

    n = k230_build_frame(buf, sizeof buf, seq, type, json);
    CHECK(n > 0);
    CHECK(n == strlen(buf));
    CHECK(buf[n - 1] == '\n');
    CHECK(buf[n] == '\0');

    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 1);
    CHECK(bad == 0);
    CHECK(p.good_frames == 1);
    CHECK(p.bad_frames == 0);
    CHECK(p.len == 0);
    CHECK(p.overflow == 0);
    CHECK(f.seq == seq);
    CHECK(strcmp(f.type, type) == 0);
    CHECK(strcmp(f.json, json) == 0);
}

static void test_crc_and_golden(void)
{
    char buf[600];
    char body[600];
    size_t n;

    /* 标准测试向量 */
    CHECK(k230_crc16((const uint8_t *)"123456789", 9) == 0x29B1);
    CHECK(k230_crc16((const uint8_t *)"", 0) == 0xFFFF);
    CHECK(k230_crc16((const uint8_t *)"123456789", 0) == 0xFFFF);

    /* 与 Python 独立实现交叉核对过的 golden：seq|type|json → crc16 */
    strcpy(body, "1|PING|{\"ts\":0}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0x11A7);
    strcpy(body, "5|VISION|{\"qr\":\"PARK-A01\",\"zone\":\"rose-garden\",\"conf\":100,\"ts\":5120}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0xB155);
    strcpy(body, "0|HELLO|{\"fw\":\"k230-park\",\"ver\":\"1.0.0\",\"camera\":\"ok\",\"lcd\":\"off\",\"uart\":\"ok\"}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0xF871);
    strcpy(body, "6|HEARTBEAT|{\"uptime\":6000,\"fps10\":287,\"frames\":172,\"qr_seen\":true,\"rx\":1,\"bad\":0}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0x2856);
    strcpy(body, "7|CMD|{\"cmd\":\"ping\",\"ts\":123456}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0x2C10);
    strcpy(body, "8|PONG|{\"ts\":123456}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0xC21C);
    strcpy(body, "4294967295|ACK|{\"seq\":4294967294}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0x035D);
    strcpy(body, "42|FUTURE_EVT|{\"k\":\"v\"}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0xA8FB);
    strcpy(body, "3|VISION|{\"qr\":\"A|B\"}");
    CHECK(k230_crc16((const uint8_t *)body, strlen(body)) == 0x4AD6);

    /* 组帧输出逐字节比对（crc 小写 4 位） */
    n = k230_build_frame(buf, sizeof buf, 1, "PING", "{\"ts\":0}");
    CHECK(n == strlen("KV1|1|PING|{\"ts\":0}|11a7\n"));
    CHECK(strcmp(buf, "KV1|1|PING|{\"ts\":0}|11a7\n") == 0);

    n = k230_build_frame(buf, sizeof buf, 5, "VISION", JSON_VISION);
    CHECK(strcmp(buf,
                 "KV1|5|VISION|{\"qr\":\"PARK-A01\",\"zone\":\"rose-garden\",\"conf\":100,\"ts\":5120}|b155\n") == 0);
    CHECK(n == strlen(buf));

    n = k230_build_frame(buf, sizeof buf, 0, "HELLO", JSON_HELLO);
    CHECK(strcmp(buf, "KV1|0|HELLO|{\"fw\":\"k230-park\",\"ver\":\"1.0.0\",\"camera\":\"ok\",\"lcd\":\"off\",\"uart\":\"ok\"}|f871\n") == 0);
    CHECK(n == strlen(buf));

    n = k230_build_frame(buf, sizeof buf, 4294967295u, "ACK", "{\"seq\":4294967294}");
    CHECK(strcmp(buf, "KV1|4294967295|ACK|{\"seq\":4294967294}|035d\n") == 0);
    CHECK(n == strlen(buf));
}

static void test_roundtrip(void)
{
    roundtrip(0u, K230_TYPE_HELLO, JSON_HELLO);
    roundtrip(5u, K230_TYPE_VISION, JSON_VISION);
    roundtrip(6u, K230_TYPE_HEARTBEAT, JSON_HEARTBEAT);
    roundtrip(7u, K230_TYPE_CMD, JSON_CMD);
    roundtrip(8u, K230_TYPE_PONG, JSON_PONG);
    roundtrip(9u, K230_TYPE_ACK, "{\"seq\":5}");
    roundtrip(4294967295u, "ACK", "{\"seq\":4294967294}");
    roundtrip(42u, "FUTURE_EVT", "{\"k\":\"v\"}");
}

static void test_chunk_equivalence(void)
{
    char a[600];
    char b[600];
    char stream[1200];
    k230_frame_t f1[2];
    k230_frame_t f2[2];
    k230_frame_t f3[2];
    k230_frame_t f4[2];
    k230_parser_t p1;
    k230_parser_t p2;
    k230_parser_t p3;
    k230_parser_t p4;
    size_t na = k230_build_frame(a, sizeof a, 5, "VISION", JSON_VISION);
    size_t nb = k230_build_frame(b, sizeof b, 6, "ACK", "{\"seq\":5}");
    size_t total = na + nb;
    int bad = -1;

    CHECK(na > 0 && nb > 0);
    memcpy(stream, a, na);
    memcpy(stream + na, b, nb);

    k230_parser_init(&p1);
    k230_parser_init(&p2);
    k230_parser_init(&p3);
    k230_parser_init(&p4);

    CHECK(feed_collect(&p1, stream, total, 1, f1, 2, &bad) == 2);
    CHECK(bad == 0);
    CHECK(p1.good_frames == 2 && p1.bad_frames == 0);

    CHECK(feed_collect(&p2, stream, total, 3, f2, 2, &bad) == 2);
    CHECK(bad == 0);
    CHECK(feed_collect(&p3, stream, total, 7, f3, 2, &bad) == 2);
    CHECK(bad == 0);
    CHECK(feed_collect(&p4, stream, total, 0, f4, 2, &bad) == 2);
    CHECK(bad == 0);

    CHECK(f1[0].seq == 5 && strcmp(f1[0].type, "VISION") == 0 && strcmp(f1[0].json, JSON_VISION) == 0);
    CHECK(f1[1].seq == 6 && strcmp(f1[1].type, "ACK") == 0 && strcmp(f1[1].json, "{\"seq\":5}") == 0);
    CHECK(memcmp(f1, f2, sizeof f1) == 0);
    CHECK(memcmp(f1, f3, sizeof f1) == 0);
    CHECK(memcmp(f1, f4, sizeof f1) == 0);
    CHECK(p2.good_frames == 2 && p2.bad_frames == 0);
    CHECK(p3.good_frames == 2 && p3.bad_frames == 0);
    CHECK(p4.good_frames == 2 && p4.bad_frames == 0);
}

static void test_garbage_resync(void)
{
    k230_parser_t p;
    k230_frame_t f;
    char buf[600];
    char line[700];
    size_t n;
    int bad = 0;

    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    {
        static const char junk[] = "boot noise\r\nAT+RST\r\nKV1|12|VI\n";
        size_t i;
        int nb = 0;
        for (i = 0; i < sizeof(junk) - 1; i++) {
            int r = k230_parser_feed(&p, (uint8_t)junk[i], &f);
            CHECK(r == 0 || r == -1);
            if (r == -1) {
                nb++;
            }
        }
        CHECK(nb == 3); /* 两行垃圾 + 一行截断 */
        CHECK(p.bad_frames == 3);
        CHECK(p.good_frames == 0);
    }
    n = k230_build_frame(buf, sizeof buf, 1, "PING", "{\"ts\":0}");
    CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 1);
    CHECK(bad == 0);
    CHECK(p.good_frames == 1);
    CHECK(p.bad_frames == 3);
    CHECK(f.seq == 1 && strcmp(f.type, "PING") == 0 && strcmp(f.json, "{\"ts\":0}") == 0);

    /* 行首是垃圾、KV1| 在行中间：整行不认，下一行恢复 */
    n = k230_build_frame(buf, sizeof buf, 2, "PONG", "{\"ts\":9}");
    line[0] = 'x';
    line[1] = 'x';
    memcpy(line + 2, buf, n);
    CHECK(feed_collect(&p, line, n + 2, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1);
    CHECK(p.bad_frames == 4);
    n = k230_build_frame(buf, sizeof buf, 3, "PONG", "{\"ts\":9}");
    CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 1);
    CHECK(bad == 0 && f.seq == 3 && strcmp(f.type, "PONG") == 0);

    /* 错误魔数 KV2| */
    n = k230_build_frame(buf, sizeof buf, 4, "PONG", "{\"ts\":9}");
    CHECK(buf[2] == '1');
    buf[2] = '2';
    CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1);
    CHECK(p.good_frames == 2);
    CHECK(p.bad_frames == 5);
}

static void test_crc_error(void)
{
    k230_parser_t p;
    k230_frame_t f;
    k230_frame_t sentinel;
    char buf[600];
    char good[600];
    size_t ng;
    int bad = 0;

    ng = k230_build_frame(good, sizeof good, 10, "VISION", JSON_VISION);
    CHECK(ng > 10);

    memset(&sentinel, 0, sizeof sentinel);
    sentinel.seq = 0xDEADBEEFu;
    strcpy(sentinel.type, "SENT");
    strcpy(sentinel.json, "{sent}");

    /* 篡改 crc 末位 */
    memcpy(buf, good, ng + 1);
    buf[ng - 2] = (buf[ng - 2] == '0') ? '1' : '0';
    k230_parser_init(&p);
    f = sentinel;
    CHECK(feed_collect(&p, buf, ng, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1);
    CHECK(p.bad_frames == 1 && p.good_frames == 0);
    CHECK(memcmp(&f, &sentinel, sizeof f) == 0); /* 失败不改 out */

    /* 篡改 payload、保留原 crc */
    memcpy(buf, good, ng + 1);
    {
        char *pos = strstr(buf, "PARK-A01");
        CHECK(pos != NULL);
        if (pos != NULL) {
            pos[0] = 'Q';
        }
    }
    CHECK(feed_collect(&p, buf, ng, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1);
    CHECK(p.bad_frames == 2);
    CHECK(memcmp(&f, &sentinel, sizeof f) == 0);

    /* 后续合法帧不受影响 */
    CHECK(feed_collect(&p, good, ng, 1, &f, 1, &bad) == 1);
    CHECK(bad == 0);
    CHECK(p.good_frames == 1 && p.bad_frames == 2);
    CHECK(f.seq == 10 && strcmp(f.type, "VISION") == 0 && strcmp(f.json, JSON_VISION) == 0);
}

static void test_overlong(void)
{
    k230_parser_t p;
    k230_frame_t f;
    char big[600];
    char frame[600];
    size_t nf;
    int bad = 0;
    int i;
    int r;

    /* 511 字节 + '\n' = 512：未溢出，只按非法行处理 */
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    memset(big, 'A', 511);
    big[511] = '\n';
    CHECK(feed_collect(&p, big, 512, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1);
    CHECK(p.overflow == 0);
    CHECK(p.bad_frames == 1);

    /* 512 字节 + '\n'：溢出，bad 只在溢出点计一次 */
    k230_parser_init(&p);
    memset(big, 'A', 512);
    big[512] = '\n';
    for (i = 0; i < 512; i++) {
        r = k230_parser_feed(&p, (uint8_t)big[i], &f);
        CHECK(r == 0);
    }
    CHECK(p.bad_frames == 1);
    CHECK(p.overflow == 1);
    CHECK(p.len == 0);
    for (i = 0; i < 40; i++) { /* 后续字节继续丢弃 */
        r = k230_parser_feed(&p, (uint8_t)'B', &f);
        CHECK(r == 0);
    }
    CHECK(p.bad_frames == 1);
    r = k230_parser_feed(&p, (uint8_t)'\n', &f);
    CHECK(r == -1);
    CHECK(p.bad_frames == 1);
    CHECK(p.overflow == 0);
    CHECK(p.len == 0);

    /* 溢出后下一帧恢复 */
    nf = k230_build_frame(frame, sizeof frame, 77, "PONG", "{\"ts\":1}");
    CHECK(nf > 0);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, frame, nf, 1, &f, 1, &bad) == 1);
    CHECK(bad == 0);
    CHECK(p.good_frames == 1 && p.bad_frames == 1);
    CHECK(f.seq == 77 && strcmp(f.type, "PONG") == 0 && strcmp(f.json, "{\"ts\":1}") == 0);

    /* 超长行里夹着完整帧：整行丢弃，不产出，下一行恢复 */
    k230_parser_init(&p);
    {
        char line[800];
        size_t len = 0;
        memset(&f, 0, sizeof f);
        memset(line, 'X', 500);
        len = 500;
        memcpy(line + len, frame, nf);
        len += nf;
        CHECK(feed_collect(&p, line, len, 1, &f, 1, &bad) == 0);
        CHECK(bad == 1);
        CHECK(p.bad_frames == 1);
        CHECK(p.good_frames == 0);
        CHECK(p.overflow == 0);
        CHECK(p.len == 0);
        CHECK(feed_collect(&p, frame, nf, 1, &f, 1, &bad) == 1);
        CHECK(p.good_frames == 1);
        CHECK(p.bad_frames == 1);
        CHECK(f.seq == 77);
    }
}

static void test_crlf(void)
{
    k230_parser_t p;
    k230_frame_t f;
    char buf[700];
    char crlf[700];
    size_t n;
    int bad = 0;

    n = k230_build_frame(buf, sizeof buf, 11, "VISION", JSON_VISION);
    CHECK(n > 2);
    memcpy(crlf, buf, n - 1);
    crlf[n - 1] = '\r';
    crlf[n] = '\n';
    crlf[n + 1] = '\0';

    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, crlf, n + 1, 1, &f, 1, &bad) == 1);
    CHECK(bad == 0);
    CHECK(p.good_frames == 1 && p.bad_frames == 0);
    CHECK(f.seq == 11 && strcmp(f.type, "VISION") == 0 && strcmp(f.json, JSON_VISION) == 0);

    /* 只有 '\r' 没有 '\n'：不产帧、不计 bad */
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, crlf, n, 1, &f, 1, &bad) == 0);
    CHECK(bad == 0);
    CHECK(p.good_frames == 0 && p.bad_frames == 0);

    /* 行内 '\r'：JSON 粗检拒绝 */
    k230_parser_init(&p);
    {
        char raw[600];
        size_t rn = raw_frame(raw, sizeof raw, "12", "PING", "{\"ts\":\r0}");
        memset(&f, 0, sizeof f);
        CHECK(rn > 0);
        CHECK(feed_collect(&p, raw, rn, 1, &f, 1, &bad) == 0);
        CHECK(bad == 1);
        CHECK(p.bad_frames == 1);
    }

    /* 两个行尾 '\r'：只剥一个，另一个破坏 crc 字段而被拒 */
    k230_parser_init(&p);
    memcpy(buf, crlf, n + 1);
    buf[n] = '\r';
    buf[n + 1] = '\n';
    CHECK(feed_collect(&p, buf, n + 2, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1);
    CHECK(p.bad_frames == 1);
}

static void test_seq_and_type(void)
{
    k230_parser_t p;
    k230_frame_t f;
    char buf[700];
    char raw[700];
    size_t n;
    int bad = 0;

    /* 最大 seq 往返 */
    n = k230_build_frame(buf, sizeof buf, 4294967295u, "ACK", "{\"seq\":4294967294}");
    CHECK(strncmp(buf, "KV1|4294967295|ACK|", 19) == 0);
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 1);
    CHECK(f.seq == 4294967295u);
    CHECK(strcmp(f.type, "ACK") == 0);
    CHECK(strcmp(f.json, "{\"seq\":4294967294}") == 0);
    CHECK(p.bad_frames == 0);

    /* seq 超 uint32 上界：CRC 正确也拒绝 */
    k230_parser_init(&p);
    n = raw_frame(raw, sizeof raw, "4294967296", "PING", "{\"ts\":0}");
    CHECK(n > 0);
    CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1 && p.bad_frames == 1);

    /* seq 空 / 负数 / 尾随字母 / 空格 / 加号 / 超 10 位 */
    {
        static const char *const badseq[] = { "", "-1", "1a", " 1", "+1", "00000000000", "99999999999" };
        size_t i;
        for (i = 0; i < sizeof(badseq) / sizeof(badseq[0]); i++) {
            k230_parser_init(&p);
            n = raw_frame(raw, sizeof raw, badseq[i], "PING", "{\"ts\":0}");
            CHECK(n > 0);
            CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 0);
            CHECK(bad == 1);
            CHECK(p.bad_frames == 1 && p.good_frames == 0);
        }
    }

    /* 未知 type：合法帧照常返回 1 */
    n = k230_build_frame(buf, sizeof buf, 43, "FUTURE_EVT", "{\"k\":\"v\"}");
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 1);
    CHECK(f.seq == 43 && strcmp(f.type, "FUTURE_EVT") == 0);
    CHECK(p.good_frames == 1 && p.bad_frames == 0);

    /* 11 字节 type 可接受；12 字节超出 type[12] 被拒 */
    {
        const char *t11 = "ABCDEFGHIJK";
        const char *t12 = "ABCDEFGHIJKL";
        n = k230_build_frame(buf, sizeof buf, 44, t11, "{}");
        CHECK(n > 0);
        k230_parser_init(&p);
        memset(&f, 0, sizeof f);
        CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 1);
        CHECK(strcmp(f.type, t11) == 0);

        k230_parser_init(&p);
        n = raw_frame(raw, sizeof raw, "45", t12, "{}");
        CHECK(n > 0);
        CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 0);
        CHECK(bad == 1 && p.bad_frames == 1);
    }

    /* type 小写 / 空 / 带符号 / 空格 / 制表符 被拒 */
    {
        static const char *const badtype[] = { "hello", "", "PIN-G", "PING X", "PING\t" };
        size_t i;
        for (i = 0; i < sizeof(badtype) / sizeof(badtype[0]); i++) {
            k230_parser_init(&p);
            n = raw_frame(raw, sizeof raw, "46", badtype[i], "{\"ts\":0}");
            CHECK(n > 0);
            CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 0);
            CHECK(bad == 1 && p.bad_frames == 1);
        }
    }
    CHECK(k230_build_frame(buf, sizeof buf, 1, "hello", "{}") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "ABCDEFGHIJKL", "{}") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "", "{}") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "A-B", "{}") == 0);
}

static void test_build_cap(void)
{
    char big[600];
    char small[64];
    char buf1[600];
    const char *json = "{\"ts\":0}";
    size_t n;

    n = k230_build_frame(big, sizeof big, 1, "PING", json);
    CHECK(n > 0);
    CHECK(n == strlen(big));
    CHECK(k230_build_frame(buf1, n + 1, 1, "PING", json) == n);
    CHECK(strcmp(buf1, big) == 0);

    /* 少 1 字节（放不下 NUL）即失败 */
    CHECK(k230_build_frame(small, n, 1, "PING", json) == 0);
    CHECK(k230_build_frame(small, n - 1, 1, "PING", json) == 0);
    CHECK(k230_build_frame(small, 0, 1, "PING", json) == 0);
    CHECK(k230_build_frame(small, 1, 1, "PING", json) == 0);

    CHECK(k230_build_frame(NULL, 100, 1, "PING", json) == 0);
    CHECK(k230_build_frame(buf1, sizeof buf1, 1, NULL, json) == 0);
    CHECK(k230_build_frame(buf1, sizeof buf1, 1, "PING", NULL) == 0);
}

static void test_json_coarse(void)
{
    k230_parser_t p;
    k230_frame_t f;
    k230_frame_t sentinel;
    char buf[700];
    char raw[700];
    char bigjson[K230_JSON_MAX + 16];
    size_t n;
    size_t i;
    int bad = 0;

    /* build 拒绝截断/非对象/控制字符/非 ASCII/空 JSON */
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "{\"qr\":\"A\"") == 0); /* 缺 '}' */
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "{\"qr\":\"A\"}x") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "\"qr\":\"A\"}") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "{") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "{\"a\":\"x\ty\"}") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "{\"a\":\"\r\"}") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "{\"q\":\"é\"}") == 0);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", "{}") > 0);

    /* 解析端：CRC 正确但 JSON 缺 '}' → -1、计 bad、不改 out */
    memset(&sentinel, 0, sizeof sentinel);
    sentinel.seq = 0x12345678u;
    strcpy(sentinel.type, "SENT");
    strcpy(sentinel.json, "{sent}");

    k230_parser_init(&p);
    f = sentinel;
    n = raw_frame(raw, sizeof raw, "21", "VISION", "{\"qr\":\"A\"");
    CHECK(n > 0);
    CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1 && p.bad_frames == 1 && p.good_frames == 0);
    CHECK(memcmp(&f, &sentinel, sizeof f) == 0);

    /* 解析端：非对象、尾随垃圾、控制字符、非 ASCII、截断、空 即使 CRC 正确也拒 */
    {
        static const char *const badjson[] = {
            "\"qr\":\"A\"}", "[1,2]", "{\"a\":1}x", "{\"a\":\t1}",
            "{\"q\":\"\xC3\xA9\"}", "{", ""
        };
        size_t k;
        for (k = 0; k < sizeof(badjson) / sizeof(badjson[0]); k++) {
            k230_parser_init(&p);
            n = raw_frame(raw, sizeof raw, "22", "VISION", badjson[k]);
            CHECK(n > 0);
            CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 0);
            CHECK(bad == 1 && p.bad_frames == 1);
        }
    }

    /* 最大 JSON 447 字节可往返 */
    CHECK(snprintf(bigjson, sizeof bigjson, "{\"p\":\"") == 6);
    for (i = 6; i < 6 + 439; i++) {
        bigjson[i] = 'x';
    }
    bigjson[6 + 439] = '"';
    bigjson[6 + 440] = '}';
    bigjson[6 + 441] = '\0';
    CHECK(strlen(bigjson) == 447);
    n = k230_build_frame(buf, sizeof buf, 1, "VISION", bigjson);
    CHECK(n == 4 + 1 + 1 + 6 + 1 + 447 + 1 + 4 + 1);
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 1);
    CHECK(strcmp(f.json, bigjson) == 0);
    CHECK(p.bad_frames == 0);

    /* 448 字节 JSON：build 返回 0；手拼正确 CRC 的完整行解析为 -1 */
    bigjson[445] = 'x';
    bigjson[446] = '"';
    bigjson[447] = '}';
    bigjson[448] = '\0';
    CHECK(strlen(bigjson) == 448);
    CHECK(k230_build_frame(buf, sizeof buf, 1, "VISION", bigjson) == 0);
    n = raw_frame(raw, sizeof raw, "1", "VISION", bigjson);
    CHECK(n > 0 && n < 512);
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1 && p.bad_frames == 1 && p.good_frames == 0);

    /* '{}' 与嵌套对象粗检通过 */
    n = raw_frame(raw, sizeof raw, "23", "VISION", "{}");
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 1);
    CHECK(strcmp(f.json, "{}") == 0);
    roundtrip(24u, "VISION", "{\"a\":{\"b\":[1,2,{}]},\"c\":\"x\"}");
}

static void test_json_helpers(void)
{
    const char *json =
        "{\"qr\":\"PARK-A01\",\"zone\":\"rose-garden\",\"conf\":100,\"ts\":5120,"
        "\"empty\":\"\",\"neg\":-7,\"min\":-2147483648,\"max\":2147483647,"
        "\"big\":2147483648,\"big2\":4294967295,\"f\":1.5,\"e\":1e3,\"sp\":5 ,"
        "\"s\":\"12x\",\"flag\":true,\"nil\":null,\"minus\":-,"
        "\"esc\":\"a\\\"b\",\"nested\":{\"qr\":\"inner\",\"conf\":1},"
        "\"arr\":[1,{\"qr\":\"deep\"}],\"last\":\"end\"}";
    const char *dup = "{\"nested\":{\"qr\":\"inner\",\"conf\":1},\"qr\":\"outer\",\"conf\":2}";
    const char *nullzone = "{\"qr\":\"PARK-A01\",\"zone\":null,\"conf\":100,\"ts\":5120}";
    char out[64];
    int32_t iv = 0;

    CHECK(k230_json_get_str(json, "qr", out, sizeof out) == 1);
    CHECK(strcmp(out, "PARK-A01") == 0);
    CHECK(k230_json_get_str(json, "zone", out, sizeof out) == 1);
    CHECK(strcmp(out, "rose-garden") == 0);
    CHECK(k230_json_get_str(json, "empty", out, sizeof out) == 1);
    CHECK(strcmp(out, "") == 0);
    CHECK(k230_json_get_str(json, "last", out, sizeof out) == 1);
    CHECK(strcmp(out, "end") == 0);
    CHECK(k230_json_get_str(json, "nested", out, sizeof out) == 0);
    CHECK(k230_json_get_str(json, "arr", out, sizeof out) == 0);
    CHECK(k230_json_get_str(json, "flag", out, sizeof out) == 0);
    CHECK(k230_json_get_str(json, "nil", out, sizeof out) == 0);
    CHECK(k230_json_get_str(json, "conf", out, sizeof out) == 0);
    CHECK(k230_json_get_str(json, "missing", out, sizeof out) == 0);
    CHECK(k230_json_get_str(json, "esc", out, sizeof out) == 1); /* \" 解码为 " */
    CHECK(strcmp(out, "a\"b") == 0);

    /* 缓冲区边界：8 字符值需 cap >= 9 */
    CHECK(k230_json_get_str(json, "qr", out, 8) == -1);
    memset(out, 'Z', sizeof out);
    CHECK(k230_json_get_str(json, "qr", out, 9) == 1);
    CHECK(strcmp(out, "PARK-A01") == 0);
    CHECK(k230_json_get_str(json, "qr", out, 0) == -1);
    CHECK(k230_json_get_str(json, "qr", NULL, 10) == -1);
    CHECK(k230_json_get_str(NULL, "qr", out, sizeof out) == -1);
    CHECK(k230_json_get_str(json, "", out, sizeof out) == -1);

    CHECK(k230_json_get_int(json, "conf", &iv) == 1 && iv == 100);
    CHECK(k230_json_get_int(json, "ts", &iv) == 1 && iv == 5120);
    CHECK(k230_json_get_int(json, "neg", &iv) == 1 && iv == -7);
    CHECK(k230_json_get_int(json, "min", &iv) == 1 && iv == INT32_MIN);
    CHECK(k230_json_get_int(json, "max", &iv) == 1 && iv == INT32_MAX);
    CHECK(k230_json_get_int(json, "sp", &iv) == 1 && iv == 5);
    CHECK(k230_json_get_int(json, "big", &iv) == -1);
    CHECK(k230_json_get_int(json, "big2", &iv) == -1);
    CHECK(k230_json_get_int(json, "f", &iv) == -1);
    CHECK(k230_json_get_int(json, "e", &iv) == -1);
    CHECK(k230_json_get_int(json, "minus", &iv) == -1);
    CHECK(k230_json_get_int(json, "s", &iv) == 0);
    CHECK(k230_json_get_int(json, "flag", &iv) == 0);
    CHECK(k230_json_get_int(json, "nil", &iv) == 0);
    CHECK(k230_json_get_int(json, "nested", &iv) == 0);
    CHECK(k230_json_get_int(json, "arr", &iv) == 0);
    CHECK(k230_json_get_int(json, "missing", &iv) == 0);
    CHECK(k230_json_get_int(NULL, "conf", &iv) == -1);
    CHECK(k230_json_get_int(json, "conf", NULL) == -1);

    /* 顶层键隔离：嵌套对象里的同名键不命中 */
    CHECK(k230_json_get_str(dup, "qr", out, sizeof out) == 1);
    CHECK(strcmp(out, "outer") == 0);
    CHECK(k230_json_get_int(dup, "conf", &iv) == 1 && iv == 2);

    /* zone 为 null（协议允许） */
    CHECK(k230_json_get_str(nullzone, "zone", out, sizeof out) == 0);
    CHECK(k230_json_get_str(nullzone, "qr", out, sizeof out) == 1);
    CHECK(strcmp(out, "PARK-A01") == 0);

    /* 尾随非法字符与负数边界 */
    CHECK(k230_json_get_int("{\"a\":12abc}", "a", &iv) == -1);
    CHECK(k230_json_get_int("{\"a\":12}", "a", &iv) == 1 && iv == 12);
    CHECK(k230_json_get_int("{\"a\":0}", "a", &iv) == 1 && iv == 0);
    CHECK(k230_json_get_int("{\"a\":-12}", "a", &iv) == 1 && iv == -12);
    CHECK(k230_json_get_int("{\"a\":-2147483649}", "a", &iv) == -1);
}

static void test_bad_lines_and_stats(void)
{
    k230_parser_t p;
    k230_frame_t f;
    char buf[700];
    char raw[700];
    size_t n;
    int bad = 0;

    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, "\n", 1, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1 && p.bad_frames == 1);
    CHECK(feed_collect(&p, "\r\n", 2, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1 && p.bad_frames == 2);
    CHECK(feed_collect(&p, "hello world\n", 12, 1, &f, 1, &bad) == 0);
    CHECK(bad == 1 && p.bad_frames == 3);

    /* 缺字段 / crc 后多内容 / crc 长度不足 / crc 非 hex → 全部 -1 */
    k230_parser_init(&p);
    {
        static const char *const badlines[] = {
            "KV1|1|PING\n",
            "KV1|1|PING|{\"ts\":0}|11a7|x\n",
            "KV1|1|PING|{\"ts\":0}|11a\n",
            "KV1|1|PING|{\"ts\":0}|11g7\n",
            "KV1|1|PING|{\"ts\":0}|11a7\r\r\n",
            "KV1|1|PING|{\"ts\":0}|11a7 \n"
        };
        size_t k;
        for (k = 0; k < sizeof(badlines) / sizeof(badlines[0]); k++) {
            CHECK(feed_collect(&p, badlines[k], strlen(badlines[k]), 1, &f, 1, &bad) == 0);
            CHECK(bad == 1);
            CHECK(p.bad_frames == (uint32_t)(k + 1));
            CHECK(p.good_frames == 0);
        }
    }

    /* 接收端容忍大写 hex */
    k230_parser_init(&p);
    {
        static const char upper[] = "KV1|1|PING|{\"ts\":0}|11A7\n";
        CHECK(feed_collect(&p, upper, sizeof(upper) - 1, 1, &f, 1, &bad) == 1);
        CHECK(f.seq == 1 && strcmp(f.type, "PING") == 0 && strcmp(f.json, "{\"ts\":0}") == 0);
        CHECK(p.good_frames == 1 && p.bad_frames == 0);
    }

    /* 未以 '\n' 结尾的残帧不产帧、不计 bad；补 '\n' 后产出 */
    n = k230_build_frame(buf, sizeof buf, 5, "VISION", JSON_VISION);
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, buf, n - 1, 1, &f, 1, &bad) == 0);
    CHECK(bad == 0 && p.good_frames == 0 && p.bad_frames == 0 && p.len == n - 1);
    CHECK(k230_parser_feed(&p, (uint8_t)'\n', &f) == 1);
    CHECK(f.seq == 5 && strcmp(f.type, "VISION") == 0 && strcmp(f.json, JSON_VISION) == 0);
    CHECK(p.good_frames == 1 && p.bad_frames == 0);

    /* json 内含 '|'：C 解析器从行尾定位 crc，可正确收帧 */
    n = k230_build_frame(buf, sizeof buf, 3, "VISION", "{\"qr\":\"A|B\"}");
    CHECK(strcmp(buf, "KV1|3|VISION|{\"qr\":\"A|B\"}|4ad6\n") == 0);
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, buf, n, 1, &f, 1, &bad) == 1);
    CHECK(f.seq == 3 && strcmp(f.json, "{\"qr\":\"A|B\"}") == 0);
    {
        char qr[16];
        CHECK(k230_json_get_str(f.json, "qr", qr, sizeof qr) == 1);
        CHECK(strcmp(qr, "A|B") == 0);
    }

    /* 解析后的 VISION 字段可被辅助函数直接读取 */
    memset(raw, 0, sizeof raw);
    n = k230_build_frame(raw, sizeof raw, 6, "VISION",
                         "{\"qr\":\"PARK-A01\",\"zone\":null,\"conf\":100,\"ts\":5120}");
    CHECK(n > 0);
    k230_parser_init(&p);
    memset(&f, 0, sizeof f);
    CHECK(feed_collect(&p, raw, n, 1, &f, 1, &bad) == 1);
    {
        char qr[32];
        int32_t conf = 0;
        CHECK(k230_json_get_str(f.json, "qr", qr, sizeof qr) == 1 && strcmp(qr, "PARK-A01") == 0);
        CHECK(k230_json_get_str(f.json, "zone", qr, sizeof qr) == 0);
        CHECK(k230_json_get_int(f.json, "conf", &conf) == 1 && conf == 100);
    }
}

int main(void)
{
    test_crc_and_golden();
    test_roundtrip();
    test_chunk_equivalence();
    test_garbage_resync();
    test_crc_error();
    test_overlong();
    test_crlf();
    test_seq_and_type();
    test_build_cap();
    test_json_coarse();
    test_json_helpers();
    test_bad_lines_and_stats();

    printf("k230_link_pc: %d checks, %d failed\n", g_checks, g_fails);
    if (g_fails == 0) {
        printf("PASS\n");
        return 0;
    }
    printf("FAILED\n");
    return 1;
}
