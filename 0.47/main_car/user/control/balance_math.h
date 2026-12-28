/**
 * @file balance_math.h
 * @brief 平衡控制纯计算: PCNT 计数增量、滑动窗口轮速、蹲姿增益调度 (不依赖 ESP-IDF, 主机可测)
 */
#ifndef BALANCE_MATH_H
#define BALANCE_MATH_H

#include <stdint.h>
#include <string.h>

/* PCNT 计数到高/低限后硬件自动清零 (ESP32-S3 TRM 第 38 章), 两采样点之间增量小于半个限值。 */
static inline int balance_encoder_delta_wrap(int current, int previous, int high_limit, int low_limit)
{
    int delta = current - previous;
    if (delta < -high_limit / 2) delta += high_limit;
    else if (delta > -low_limit / 2) delta += low_limit;
    return delta;
}

/* 轮速统计: 最近 10 个控制周期 (100 ms) 的总脉冲 / 窗口实测时长。
 * 换算: rpm = 脉冲数 × 60 / (窗口秒数 × 44 × 减速比)。 */
#define BAL_RPM_WINDOW_CYCLES 10
#define BAL_ENCODER_PULSES_PER_REV 44

typedef struct {
    int pulses[2];     /* 该周期两轮各自的脉冲增量 */
    int64_t start_us;  /* 该周期起始时刻 (上一周期末) */
} balance_rpm_interval_t;

typedef struct {
    balance_rpm_interval_t win[BAL_RPM_WINDOW_CYCLES];
    unsigned next;      /* 下一个被覆盖 (最旧) 的下标 */
    int pulses[2];      /* 窗口内两轮脉冲和 */
    int64_t prev_us;    /* 上一周期时刻 */
} balance_rpm_window_t;

/** @brief 清空窗口; now_us 作为第一个周期的起始时刻。 */
static inline void balance_rpm_window_reset(balance_rpm_window_t *w, int64_t now_us)
{
    memset(w, 0, sizeof(*w));
    w->prev_us = now_us;
}

/**
 * @brief 推入一个控制周期的编码器增量并更新轮速。
 * @param w       窗口状态
 * @param d1,d2   本周期左右轮脉冲增量 (已做回绕修正)
 * @param now_us  本周期时刻 (µs)
 * @param gear    减速比 (>0)
 * @param rpm     [出参] 编码器空间轮速 (左, 右); 窗口未满 10 周期时保持原值
 */
static inline void balance_rpm_window_push(balance_rpm_window_t *w, int d1, int d2,
                                           int64_t now_us, float gear, float rpm[2])
{
    balance_rpm_interval_t *slot = &w->win[w->next];
    w->pulses[0] += d1 - slot->pulses[0];
    w->pulses[1] += d2 - slot->pulses[1];
    slot->pulses[0] = d1;
    slot->pulses[1] = d2;
    slot->start_us = w->prev_us;
    w->prev_us = now_us;
    w->next = (w->next + 1) % BAL_RPM_WINDOW_CYCLES;

    int64_t start_us = w->win[w->next].start_us;
    if (start_us <= 0 || now_us <= start_us) return;
    float k = 60000000.0f / ((float)(now_us - start_us) * BAL_ENCODER_PULSES_PER_REV * gear);
    rpm[0] = (float)w->pulses[0] * k;
    rpm[1] = (float)w->pulses[1] * k;
}

/* 蹲姿增益调度: 腿角 ≤40° 用站姿增益 (倍率 1), ≥100° 用蹲姿倍率, 中间线性过渡。
 * 腿越短车身等效转动惯量越小, 同增益环路增益越大, 蹲姿 P/D 分开缩:
 * P 0.55 保刚度 (KP_eff 9.9), D 0.50 防自激 (KD_eff 0.45 @kd=0.9)。 */
#define BAL_GAIN_STAND_ANGLE   40.0f
#define BAL_GAIN_CROUCH_ANGLE 100.0f
#define BAL_GAIN_CROUCH_KP     0.55f
#define BAL_GAIN_CROUCH_KD     0.50f

/** @brief 按腿角 (°) 返回通道倍率: crouch_k 为蹲姿处的倍率, 站姿恒为 1.0。 */
static inline float balance_posture_gain_at(float ang, float crouch_k)
{
    if (ang <= BAL_GAIN_STAND_ANGLE) return 1.0f;
    if (ang >= BAL_GAIN_CROUCH_ANGLE) return crouch_k;
    float t = (ang - BAL_GAIN_STAND_ANGLE) /
              (BAL_GAIN_CROUCH_ANGLE - BAL_GAIN_STAND_ANGLE);
    return 1.0f - t * (1.0f - crouch_k);
}

/* 40° 站姿 P×0.90、D×7/9，至 70° 线性恢复原倍率。 */
static inline float balance_drive_gain(float ang, float crouch_k)
{
    float stand = (ang <= 40.f) ? 1.f : (ang >= 70.f ? 0.f : (70.f - ang) / 30.f);
    float reduction = crouch_k == BAL_GAIN_CROUCH_KD ? 2.f / 9.f : 0.10f;
    return balance_posture_gain_at(ang, crouch_k) * (1.f - stand * reduction);
}

#endif /* BALANCE_MATH_H */
