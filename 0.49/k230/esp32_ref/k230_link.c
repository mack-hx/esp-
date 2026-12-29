#include "k230_link.h"

#include <stdio.h>
#include <string.h>

/* ------------------------------------------------------------------ CRC-16 */

static uint16_t crc16_update(uint16_t crc, const uint8_t *data, size_t len)
{
    size_t i;
    int bit;

    for (i = 0; i < len; i++) {
        crc ^= (uint16_t)((uint16_t)data[i] << 8);
        for (bit = 0; bit < 8; bit++) {
            if (crc & 0x8000u) {
                crc = (uint16_t)((uint16_t)(crc << 1) ^ 0x1021u);
            } else {
                crc = (uint16_t)(crc << 1);
            }
        }
    }
    return crc;
}

uint16_t k230_crc16(const uint8_t *data, size_t len)
{
    return crc16_update(0xFFFFu, data, len);
}

/* ------------------------------------------------------------- 字段校验 */

/* type：[A-Z0-9_]{1, K230_TYPE_MAX-1} */
static int valid_type(const char *s, size_t len)
{
    size_t i;

    if (len == 0 || len >= K230_TYPE_MAX) {
        return 0;
    }
    for (i = 0; i < len; i++) {
        char c = s[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_')) {
            return 0;
        }
    }
    return 1;
}

/* json 粗检：可打印 ASCII，'{' 开头 '}' 结尾，长度 2..K230_JSON_MAX-1。 */
static int valid_json(const char *s, size_t len)
{
    size_t i;

    if (len < 2 || len >= K230_JSON_MAX) {
        return 0;
    }
    if (s[0] != '{' || s[len - 1] != '}') {
        return 0;
    }
    for (i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x20u || c > 0x7Eu) {
            return 0;
        }
    }
    return 1;
}

static int hex_val(char c)
{
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    if (c >= 'A' && c <= 'F') {
        return c - 'A' + 10;
    }
    return -1;
}

/* seq：1..10 位十进制数字，值 <= 4294967295。 */
static int parse_seq(const char *s, size_t len, uint32_t *out)
{
    uint64_t v = 0;
    size_t i;

    if (len == 0 || len > 10) {
        return 0;
    }
    for (i = 0; i < len; i++) {
        if (s[i] < '0' || s[i] > '9') {
            return 0;
        }
        v = v * 10u + (uint64_t)(s[i] - '0');
        if (v > 0xFFFFFFFFu) {
            return 0;
        }
    }
    *out = (uint32_t)v;
    return 1;
}

/*
 * 解析一整行（不含 '\n'，已去掉行尾 '\r'）。
 * 返回 1：合法并填充 out；返回 0：非法（out 不被修改）。
 * json 可含 '|'，故从行尾向左定位 crc16 与第四个 '|'。
 */
static int parse_line(const char *line, size_t len, k230_frame_t *out)
{
    const char *start;
    const char *end;
    const char *p;
    const char *seq_s;
    const char *type_s;
    const char *json_s;
    size_t seq_len;
    size_t type_len;
    size_t json_len;
    uint32_t seq;
    uint16_t want = 0;
    uint16_t got;
    int i;

    if (len < 5 || memcmp(line, "KV1|", 4) != 0) {
        return 0;
    }
    if (line[len - 5] != '|') {
        return 0;
    }
    for (i = 0; i < 4; i++) {
        int h = hex_val(line[len - 4 + i]);
        if (h < 0) {
            return 0;
        }
        want = (uint16_t)((uint16_t)(want << 4) | (uint16_t)h);
    }

    start = line + 4;        /* <seq> 起点 */
    end = line + len - 5;    /* json 之后、crc16 之前的 '|' */

    p = memchr(start, '|', (size_t)(end - start));
    if (p == NULL) {
        return 0;
    }
    seq_s = start;
    seq_len = (size_t)(p - start);

    type_s = p + 1;
    p = memchr(type_s, '|', (size_t)(end - type_s));
    if (p == NULL) {
        return 0;
    }
    type_len = (size_t)(p - type_s);

    json_s = p + 1;
    json_len = (size_t)(end - json_s);

    /* 先校验 CRC（范围 <seq>|<type>|<json>），再校验字段内容。 */
    got = k230_crc16((const uint8_t *)start, (size_t)(end - start));
    if (got != want) {
        return 0;
    }
    if (!parse_seq(seq_s, seq_len, &seq)) {
        return 0;
    }
    if (!valid_type(type_s, type_len)) {
        return 0;
    }
    if (!valid_json(json_s, json_len)) {
        return 0;
    }

    out->seq = seq;
    memcpy(out->type, type_s, type_len);
    out->type[type_len] = '\0';
    memcpy(out->json, json_s, json_len);
    out->json[json_len] = '\0';
    return 1;
}

/* ---------------------------------------------------------------- 解析器 */

void k230_parser_init(k230_parser_t *p)
{
    if (p == NULL) {
        return;
    }
    memset(p, 0, sizeof(*p));
}

int k230_parser_feed(k230_parser_t *p, uint8_t byte, k230_frame_t *out)
{
    size_t len;

    if (p == NULL) {
        return -1;
    }

    if (byte == (uint8_t)'\n') {
        if (p->overflow) {
            /* 溢出期间 bad_frames 已在溢出点计过，这里只结束坏行。 */
            p->overflow = 0;
            p->len = 0;
            return -1;
        }
        len = p->len;
        p->len = 0;
        if (len > 0 && p->buf[len - 1] == '\r') {
            len--;
        }
        if (out != NULL && len > 0 && parse_line(p->buf, len, out)) {
            p->good_frames++;
            return 1;
        }
        p->bad_frames++;
        return -1;
    }

    if (p->overflow) {
        return 0;
    }
    if (p->len >= (size_t)(K230_LINE_MAX - 1)) {
        /* 已存 511 字节又来非 '\n'：整行超出 512（含 '\n'），开始丢弃。 */
        p->overflow = 1;
        p->len = 0;
        p->bad_frames++;
        return 0;
    }
    p->buf[p->len++] = (char)byte;
    return 0;
}

/* ------------------------------------------------------------------ 组帧 */

size_t k230_build_frame(char *buf, size_t cap, uint32_t seq, const char *type, const char *json)
{
    char seqbuf[12];
    int seq_len;
    size_t type_len;
    size_t json_len;
    size_t total;
    int written;
    uint16_t crc;

    if (buf == NULL || type == NULL || json == NULL) {
        return 0;
    }
    type_len = strlen(type);
    json_len = strlen(json);
    if (!valid_type(type, type_len) || !valid_json(json, json_len)) {
        return 0;
    }

    seq_len = snprintf(seqbuf, sizeof(seqbuf), "%lu", (unsigned long)seq);
    if (seq_len <= 0 || (size_t)seq_len >= sizeof(seqbuf)) {
        return 0;
    }

    /* "KV1|" + seq + "|" + type + "|" + json + "|" + 4 位 crc + "\n" */
    total = 4u + (size_t)seq_len + 1u + type_len + 1u + json_len + 1u + 4u + 1u;
    if (cap < total + 1u) {
        return 0;
    }

    crc = 0xFFFFu;
    crc = crc16_update(crc, (const uint8_t *)seqbuf, (size_t)seq_len);
    crc = crc16_update(crc, (const uint8_t *)"|", 1);
    crc = crc16_update(crc, (const uint8_t *)type, type_len);
    crc = crc16_update(crc, (const uint8_t *)"|", 1);
    crc = crc16_update(crc, (const uint8_t *)json, json_len);

    written = snprintf(buf, cap, "KV1|%s|%s|%s|%04x\n",
                       seqbuf, type, json, (unsigned int)crc);
    if (written < 0 || (size_t)written != total) {
        buf[0] = '\0';
        return 0;
    }
    return total;
}

/* ------------------------------------------------------------ JSON 顶层读 */

static const char *json_skip_ws(const char *p)
{
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') {
        p++;
    }
    return p;
}

/* p 指向开头双引号；返回闭合引号之后的位置，格式坏返回 NULL。 */
static const char *json_skip_string(const char *p)
{
    p++;
    while (*p != '\0' && *p != '"') {
        if (*p == '\\') {
            p++;
            if (*p == '\0') {
                return NULL;
            }
        }
        p++;
    }
    if (*p != '"') {
        return NULL;
    }
    return p + 1;
}

/* 跳过一个 JSON 值，返回其后位置；格式坏返回 NULL。 */
static const char *json_skip_value(const char *p)
{
    const char *s;

    p = json_skip_ws(p);
    if (*p == '"') {
        return json_skip_string(p);
    }
    if (*p == '{' || *p == '[') {
        int depth = 0;
        for (;;) {
            if (*p == '\0') {
                return NULL;
            }
            if (*p == '"') {
                p = json_skip_string(p);
                if (p == NULL) {
                    return NULL;
                }
                continue;
            }
            if (*p == '{' || *p == '[') {
                depth++;
            } else if (*p == '}' || *p == ']') {
                depth--;
                if (depth == 0) {
                    return p + 1;
                }
            }
            p++;
        }
    }
    s = p;
    while (*p != '\0' && *p != ',' && *p != '}' && *p != ']' &&
           *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') {
        p++;
    }
    return (p == s) ? NULL : p;
}

/* 在顶层对象中找 key，返回 1 并把值起点写入 *val_out。 */
static int json_find_top_value(const char *json, const char *key, const char **val_out)
{
    const char *p;
    size_t key_len;

    if (json == NULL || key == NULL) {
        return 0;
    }
    key_len = strlen(key);
    if (key_len == 0) {
        return 0;
    }
    p = json_skip_ws(json);
    if (*p != '{') {
        return 0;
    }
    p++;
    for (;;) {
        const char *kstart;
        size_t klen;

        p = json_skip_ws(p);
        if (*p == '}') {
            return 0;
        }
        if (*p != '"') {
            return 0;
        }
        {
            const char *kend = json_skip_string(p);
            if (kend == NULL) {
                return 0;
            }
            kstart = p + 1;
            klen = (size_t)((kend - 1) - kstart);
            p = json_skip_ws(kend);
        }
        if (*p != ':') {
            return 0;
        }
        p = json_skip_ws(p + 1);
        if (klen == key_len && memcmp(kstart, key, klen) == 0) {
            if (*p == '\0') {
                return 0;
            }
            *val_out = p;
            return 1;
        }
        p = json_skip_value(p);
        if (p == NULL) {
            return 0;
        }
        p = json_skip_ws(p);
        if (*p == ',') {
            p++;
            continue;
        }
        return 0;
    }
}

/* 读 4 位十六进制；失败返回 -1。 */
static int json_hex4(const char *p, uint32_t *out)
{
    uint32_t v = 0;
    int i;

    for (i = 0; i < 4; i++) {
        int h = hex_val(p[i]);
        if (h < 0) {
            return -1;
        }
        v = (v << 4) | (uint32_t)h;
    }
    *out = v;
    return 0;
}

/* 追加一个 Unicode 码点到 UTF-8 输出；放不下或码点非法返回 -1。 */
static int json_put_utf8(char *out, size_t cap, size_t *n, uint32_t cp)
{
    unsigned char b[4];
    size_t k;
    size_t i;

    if (cp < 0x80u) {
        b[0] = (unsigned char)cp;
        k = 1;
    } else if (cp < 0x800u) {
        b[0] = (unsigned char)(0xC0u | (cp >> 6));
        b[1] = (unsigned char)(0x80u | (cp & 0x3Fu));
        k = 2;
    } else if (cp < 0x10000u) {
        if (cp >= 0xD800u && cp <= 0xDFFFu) {
            return -1; /* 未配对代理项 */
        }
        b[0] = (unsigned char)(0xE0u | (cp >> 12));
        b[1] = (unsigned char)(0x80u | ((cp >> 6) & 0x3Fu));
        b[2] = (unsigned char)(0x80u | (cp & 0x3Fu));
        k = 3;
    } else if (cp <= 0x10FFFFu) {
        b[0] = (unsigned char)(0xF0u | (cp >> 18));
        b[1] = (unsigned char)(0x80u | ((cp >> 12) & 0x3Fu));
        b[2] = (unsigned char)(0x80u | ((cp >> 6) & 0x3Fu));
        b[3] = (unsigned char)(0x80u | (cp & 0x3Fu));
        k = 4;
    } else {
        return -1;
    }
    if (*n + k >= cap) {
        return -1;
    }
    for (i = 0; i < k; i++) {
        out[(*n)++] = (char)b[i];
    }
    return 0;
}

int k230_json_get_str(const char *json, const char *key, char *out, size_t cap)
{
    const char *v;
    size_t n = 0;

    if (json == NULL || key == NULL || key[0] == '\0' || out == NULL || cap == 0) {
        return -1;
    }
    out[0] = '\0';
    if (!json_find_top_value(json, key, &v)) {
        return 0;
    }
    if (*v != '"') {
        return 0; /* null / 数字 / 布尔 / 对象 / 数组：不是字符串 */
    }
    v++;
    while (*v != '\0' && *v != '"') {
        unsigned char c = (unsigned char)*v;
        if (c < 0x20u) {
            out[0] = '\0';
            return -1;
        }
        if (c != '\\') {
            if (n + 1u >= cap) {
                out[0] = '\0';
                return -1;
            }
            out[n++] = (char)c;
            v++;
            continue;
        }
        /* 反斜杠转义：与 Python _esc_string / 标准 JSON 对齐 */
        v++;
        c = (unsigned char)*v;
        if (c == '"' || c == '\\' || c == '/') {
            if (n + 1u >= cap) {
                out[0] = '\0';
                return -1;
            }
            out[n++] = (char)c;
            v++;
        } else if (c == 'b' || c == 'f' || c == 'n' || c == 'r' || c == 't') {
            char e = (c == 'b') ? '\b' : (c == 'f') ? '\f' : (c == 'n') ? '\n' : (c == 'r') ? '\r' : '\t';
            if (n + 1u >= cap) {
                out[0] = '\0';
                return -1;
            }
            out[n++] = e;
            v++;
        } else if (c == 'u') {
            uint32_t cp;
            if (json_hex4(v + 1, &cp) != 0) {
                out[0] = '\0';
                return -1;
            }
            v += 5;
            if (cp >= 0xD800u && cp <= 0xDBFFu) {
                uint32_t lo;
                if (v[0] != '\\' || v[1] != 'u' || json_hex4(v + 2, &lo) != 0 || lo < 0xDC00u || lo > 0xDFFFu) {
                    out[0] = '\0';
                    return -1; /* 高代理后必须紧跟低代理 */
                }
                cp = 0x10000u + ((cp - 0xD800u) << 10) + (lo - 0xDC00u);
                v += 6;
            }
            if (json_put_utf8(out, cap, &n, cp) != 0) {
                out[0] = '\0';
                return -1;
            }
        } else {
            out[0] = '\0';
            return -1; /* 未知转义或结尾反斜杠 */
        }
    }
    if (*v != '"') {
        out[0] = '\0';
        return -1;
    }
    out[n] = '\0';
    return 1;
}

int k230_json_get_int(const char *json, const char *key, int32_t *out)
{
    const char *v;
    int neg = 0;
    uint64_t acc = 0;

    if (json == NULL || key == NULL || key[0] == '\0' || out == NULL) {
        return -1;
    }
    if (!json_find_top_value(json, key, &v)) {
        return 0;
    }
    if (*v == '-') {
        neg = 1;
        v++;
    }
    if (*v < '0' || *v > '9') {
        return neg ? -1 : 0; /* "-" 后无数字为格式错；其它非数字值视为非整数 */
    }
    while (*v >= '0' && *v <= '9') {
        acc = acc * 10u + (uint64_t)(*v - '0');
        if (acc > 2147483648ULL) {
            return -1;
        }
        v++;
    }
    if (*v == '.' || *v == 'e' || *v == 'E') {
        return -1; /* 非整数 */
    }
    if (!(*v == '\0' || *v == ',' || *v == '}' || *v == ']' ||
          *v == ' ' || *v == '\t' || *v == '\r' || *v == '\n')) {
        return -1; /* 尾随非法字符 */
    }
    if (neg) {
        *out = (acc == 2147483648ULL) ? INT32_MIN : (int32_t)(-(int64_t)acc);
    } else {
        if (acc > 2147483647ULL) {
            return -1;
        }
        *out = (int32_t)acc;
    }
    return 1;
}
