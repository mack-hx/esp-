#ifndef K230_LINK_H
#define K230_LINK_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * K230-Park-Link v1 参考实现（见 0.47/k230/PROTOCOL.md）。
 * 帧：KV1|<seq>|<type>|<json>|<crc16>\n
 * crc16：CRC-16/CCITT-FALSE，范围 <seq>|<type>|<json>，4 位小写十六进制。
 * 零动态内存，C99；解析器不依赖任何 ESP-IDF / POSIX 接口。
 */

/* 单帧上限（含行尾 '\n'），行缓冲同值。 */
#define K230_LINE_MAX 512
/* type 缓冲大小（含 NUL），即 type 最长 11 字节。 */
#define K230_TYPE_MAX 12
/* json 缓冲大小（含 NUL），即 json 最长 447 字节。 */
#define K230_JSON_MAX 448

/* 已知 type 常量。接收方不因未知 type 丢帧：未知 type 合法帧照常返回 1。 */
#define K230_TYPE_HELLO     "HELLO"
#define K230_TYPE_VISION    "VISION"
#define K230_TYPE_HEARTBEAT "HEARTBEAT"
#define K230_TYPE_PONG      "PONG"
#define K230_TYPE_ACK       "ACK"
#define K230_TYPE_CMD       "CMD"

typedef struct {
    uint32_t seq;
    char type[K230_TYPE_MAX];  /* NUL 结尾 */
    char json[K230_JSON_MAX];  /* 原始 JSON 对象字符串，不做完整解析；NUL 结尾 */
} k230_frame_t;

typedef struct {
    char buf[K230_LINE_MAX];   /* 当前行内容（不含 '\n'），最多 K230_LINE_MAX-1 字节 */
    size_t len;                /* buf 中有效字节数 */
    uint8_t overflow;          /* 1 = 正在丢弃超长行，直到下一个 '\n' */
    uint8_t reserved[3];
    uint32_t good_frames;      /* 已产出的合法帧数（未知 type 也计入） */
    uint32_t bad_frames;       /* 非法行数：CRC/格式/JSON 粗检失败、溢出、非 KV1| 行 */
} k230_parser_t;

/*
 * CRC-16/CCITT-FALSE：poly 0x1021，init 0xFFFF，不反射，xorout 0。
 * data/len 为待校验字节区间；len=0 返回 0xFFFF。
 */
uint16_t k230_crc16(const uint8_t *data, size_t len);

/* 清零解析器状态。 */
void k230_parser_init(k230_parser_t *p);

/*
 * 喂入 1 字节。
 * 返回 1：收完一行且合法，*out 已填充（未知 type 也返回 1，由上层决定忽略）。
 * 返回 0：尚无完整帧。
 * 返回 -1：收到完整行但非法（CRC/格式/JSON 粗检失败、非 KV1| 行、空行、溢出行的
 *         终止 '\n'），已计入 bad_frames；*out 不被修改。
 * 行内容上限 511 字节（加 '\n' 共 512）；超出即进入溢出丢弃，bad_frames 在溢出
 * 发生的那一字节加 1，终止 '\n' 返回 -1 但不再重复计数。
 * 容忍行尾 '\r'（"\r\n"）；行内其它位置出现 '\r' 视为格式错误。
 * 只识别行首为 "KV1|" 的行；垃圾前缀需以 '\n' 结束，之后下一行重新同步。
 */
int k230_parser_feed(k230_parser_t *p, uint8_t byte, k230_frame_t *out);

/*
 * 生成完整帧（含结尾 '\n' 与 NUL），返回写入字节数（不含 NUL）。
 * 返回 0：cap 不足（需 total+1）、type/json 非法（type 需为 [A-Z0-9_]{1,11}，
 *         json 需为可打印 ASCII 的 '{'...'}'、长度 2..447）、或参数为 NULL。
 * 本函数产出的帧必能被 k230_parser_feed 接受。
 */
size_t k230_build_frame(char *buf, size_t cap, uint32_t seq, const char *type, const char *json);

/*
 * 顶层键读取：只查 json 顶层对象字段；键按原始字节比较（含转义的键不匹配但会被完整跳过，不影响后续键）。
 * k230_json_get_str：值须为双引号字符串；返回 1 成功（out 为 NUL 结尾、已解码 UTF-8 文本）。
 *   支持标准 JSON 转义与 \uXXXX（含代理对）；与 Python dumps_compact 输出互通。
 *   返回 0：键不存在或值不是字符串（如 null / 数字）。
 *   返回 -1：未知转义、未配对代理项、未转义控制字符、缺闭合引号、out/cap 不足或参数非法。
 * k230_json_get_int：值须为十进制整数（可选负号），范围 int32。
 *   返回 1 成功；返回 0：键不存在或值不是数字开头（字符串/null/true/false/对象）。
 *   返回 -1：小数/指数、尾随非法字符、int32 溢出或参数非法。
 * 失败时 *out 不保证保留原值（get_str 失败时 out[0]='\0'）。
 */
int k230_json_get_str(const char *json, const char *key, char *out, size_t cap);
int k230_json_get_int(const char *json, const char *key, int32_t *out);

#ifdef __cplusplus
}
#endif

#endif /* K230_LINK_H */
