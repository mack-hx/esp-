/**
 * @file test_balance_math_pc.c
 * @brief balance_math.h 离线单元测试 (PC 上 gcc 直接跑, 不烧硬件)
 *
 * 覆盖:
 *   1) PCNT 计数到 ±限位自动清零后, balance_encoder_delta_wrap 的增量还原
 *      (按 ESP32-S3 TRM 第 38 章: 达到高/低限硬件清零, 不是二进制回绕)
 *   2) 100 ms 滑动窗口轮速: 窗口未满、等间隔、抖动间隔、减速比换算
 *   3) 蹲姿增益调度在 40°/70°/100° 的取值与边界
 *
 * 编译运行:
 *   cd 0.48
 *   gcc -std=c99 -Wall -Wextra test/test_balance_math_pc.c \
 *       -o /tmp/balance_math_test -I main_car/user/control -lm
 *   /tmp/balance_math_test
 */

#include <stdio.h>
#include <math.h>
#include <stdlib.h>

#include "balance_math.h"

static int g_pass = 0;
static int g_fail = 0;

#define CHECK(cond, fmt, ...)                                          \
    do {                                                                \
        if (cond) {                                                     \
            g_pass++;                                                   \
            printf("  [PASS] " fmt "\n", ##__VA_ARGS__);                \
        } else {                                                        \
            g_fail++;                                                   \
            printf("  [FAIL] " fmt "\n", ##__VA_ARGS__);                \
        }                                                               \
    } while (0)

#define HI  32767
#define LO  (-32768)

/* 计数器模型: 达到高/低限立即清零 (与 TRM 描述一致)。返回清零次数。 */
typedef struct {
    int value;
    int resets;
} pcnt_model_t;

static void pcnt_step(pcnt_model_t *c, int dir)
{
    if (dir > 0) {
        c->value++;
        if (c->value >= HI) { c->value = 0; c->resets++; }
    } else {
        c->value--;
        if (c->value <= LO) { c->value = 0; c->resets++; }
    }
}

/* ========== 1) 编码器增量 ========== */
static void test_encoder_delta(void)
{
    printf("\n=== 编码器计数 (PCNT 限位清零) ===\n");

    CHECK(balance_encoder_delta_wrap(10, 4, HI, LO) == 6, "普通正增量 4→10 = +6");
    CHECK(balance_encoder_delta_wrap(4, 10, HI, LO) == -6, "普通负增量 10→4 = -6");
    CHECK(balance_encoder_delta_wrap(0, 0, HI, LO) == 0, "不变 = 0");

    /* 正向越过高限: 32766 → (+1) 到 32767 → 清零 → 0 → ... → 4 */
    CHECK(balance_encoder_delta_wrap(4, 32766, HI, LO) == 5,
          "正向越过高限清零 32766→4 = +5 (当前实现 %d)",
          balance_encoder_delta_wrap(4, 32766, HI, LO));
    CHECK(balance_encoder_delta_wrap(0, 32000, HI, LO) == 767,
          "清零落在采样点之间 32000→0 = +767 (当前实现 %d)",
          balance_encoder_delta_wrap(0, 32000, HI, LO));

    /* 反向越过低限: -32767 → (-1) 到 -32768 → 清零 → 0 → ... → -4 */
    CHECK(balance_encoder_delta_wrap(-4, -32767, HI, LO) == -5,
          "反向越过低限清零 -32767→-4 = -5 (当前实现 %d)",
          balance_encoder_delta_wrap(-4, -32767, HI, LO));
    CHECK(balance_encoder_delta_wrap(0, -32000, HI, LO) == -768,
          "清零落在采样点之间 -32000→0 = -768 (当前实现 %d)",
          balance_encoder_delta_wrap(0, -32000, HI, LO));

    /* 随机逐步推进 (每步 1..300 个脉冲, 方向随机), 累计真实脉冲 vs 增量求和 */
    srand(20261226);
    pcnt_model_t m = { .value = 0, .resets = 0 };
    long long truth_pos = 0, truth_neg = 0, est = 0;
    int prev = m.value;
    int bad = 0;
    for (int tick = 0; tick < 200000; tick++) {
        int n = 1 + rand() % 300;
        /* 单向运行一段再折返, 让高限和低限都被反复穿过 */
        int dir = ((tick / 700) % 2 == 0) ? 1 : -1;
        for (int k = 0; k < n; k++) {
            pcnt_step(&m, dir);
            if (dir > 0) truth_pos++; else truth_neg++;
        }
        int cur = m.value;
        est += balance_encoder_delta_wrap(cur, prev, HI, LO);
        prev = cur;
    }
    long long truth = truth_pos - truth_neg;
    long long err = llabs(truth - est);
    /* 每穿过一次限位, 边界那一拍是否计入取决于采样落在清零前/后, 最多差 1 脉冲/次。
     * 200000 拍里穿限约 200000*150/32767 ≈ 900 次, 所以用容差 resets。 */
    if (err > m.resets + 2) bad = 1;
    printf("  随机 200000 拍: 真实 %lld 脉冲, 还原 %lld, 穿限 %d 次, 误差 %lld\n",
           truth, est, m.resets, err);
    CHECK(bad == 0 && m.resets > 100,
          "随机 200000 拍累计增量还原误差 %lld ≤ 穿限次数 %d (不是 65535 级跳变)",
          err, m.resets);

    /* 单拍大增量 (300 脉冲) 跨限也必须准确 */
    pcnt_model_t c = { .value = 32500, .resets = 0 };
    for (int k = 0; k < 300; k++) pcnt_step(&c, 1);
    CHECK(balance_encoder_delta_wrap(c.value, 32500, HI, LO) == 300,
          "单拍 300 脉冲跨高限: 32500→%d 还原 = %d", c.value,
          balance_encoder_delta_wrap(c.value, 32500, HI, LO));
}

/* ========== 2) 100 ms 滑动窗口轮速 ========== */
static void test_rpm_window(void)
{
    printf("\n=== 滑动窗口轮速 (100 ms / 10 周期) ===\n");

    balance_rpm_window_t w;
    int64_t t0 = 1000000;           /* µs, 非零基准时刻 */
    float rpm[2] = { -1.0f, -2.0f };
    balance_rpm_window_reset(&w, t0);

    /* 每 10 ms 来 22 个脉冲: 2200 脉冲/s, gear=30, 44 脉冲/转
     * → 2200 / (44×30) = 1.6667 转/s = 100 rpm */
    const int d = 22;
    for (int k = 1; k < BAL_RPM_WINDOW_CYCLES; k++) {
        balance_rpm_window_push(&w, d, 2 * d, t0 + k * 10000, 30.0f, rpm);
        if (k == 1) CHECK(rpm[0] == -1.0f, "窗口未满 (第 1 周期) → 保持旧值, 不出假速度");
    }
    balance_rpm_window_push(&w, d, 2 * d, t0 + BAL_RPM_WINDOW_CYCLES * 10000, 30.0f, rpm);
    CHECK(fabsf(rpm[0] - 100.0f) < 0.01f && fabsf(rpm[1] - 200.0f) < 0.02f,
          "满窗第一拍: 左 %.3f rpm (期望 100), 右 %.3f rpm (期望 200)",
          (double)rpm[0], (double)rpm[1]);

    /* 之后每拍继续 22 脉冲, 轮速保持 100 rpm */
    for (int k = 0; k < 100; k++) {
        balance_rpm_window_push(&w, d, 2 * d, t0 + (BAL_RPM_WINDOW_CYCLES + 1 + k) * 10000, 30.0f, rpm);
    }
    CHECK(fabsf(rpm[0] - 100.0f) < 0.01f, "连续 100 拍后仍 100 rpm (%.3f)", (double)rpm[0]);

    /* 窗口分母用实测时长: 脉冲率不变但周期拉长 → rpm 按实际时间下降 */
    balance_rpm_window_reset(&w, t0);
    rpm[0] = rpm[1] = 0.0f;
    for (int k = 1; k <= BAL_RPM_WINDOW_CYCLES; k++) {
        balance_rpm_window_push(&w, d, d, t0 + k * 20000, 30.0f, rpm);  /* 20 ms 周期 */
    }
    /* 10 拍 × 20 ms = 200 ms; 220 脉冲 / 0.2 s = 1100 脉冲/s → 50 rpm */
    CHECK(fabsf(rpm[0] - 50.0f) < 0.01f,
          "20 ms 抖动周期 (实际窗口 200 ms): %.3f rpm (期望按实测时长 50, 不是按名义 100)",
          (double)rpm[0]);

    /* 减速比减半 → 轮速翻倍 */
    balance_rpm_window_reset(&w, t0);
    for (int k = 1; k <= BAL_RPM_WINDOW_CYCLES; k++) {
        balance_rpm_window_push(&w, d, d, t0 + k * 10000, 15.0f, rpm);
    }
    CHECK(fabsf(rpm[0] - 200.0f) < 0.02f, "gear 30→15: %.2f rpm (期望 200)", (double)rpm[0]);

    /* 停转 10 拍后回到 0 */
    for (int k = 1; k <= BAL_RPM_WINDOW_CYCLES; k++) {
        balance_rpm_window_push(&w, 0, 0, t0 + (BAL_RPM_WINDOW_CYCLES + k) * 10000, 15.0f, rpm);
    }
    CHECK(rpm[0] == 0.0f && rpm[1] == 0.0f, "停转满窗后归零 (%.3f)", (double)rpm[0]);

    /* 与编码器增量衔接: 正反各 100 脉冲的来回运动, 窗口结束后净轮速 0 */
    pcnt_model_t m = { .value = 32000, .resets = 0 };
    int prev = m.value;
    balance_rpm_window_reset(&w, t0);
    rpm[0] = rpm[1] = 0.0f;
    int64_t now = t0;
    for (int k = 1; k <= BAL_RPM_WINDOW_CYCLES; k++) {
        for (int p = 0; p < 20; p++) pcnt_step(&m, (k % 2 == 0) ? 1 : -1);
        int delta = balance_encoder_delta_wrap(m.value, prev, HI, LO);
        prev = m.value;
        now += 10000;
        balance_rpm_window_push(&w, delta, delta, now, 30.0f, rpm);
    }
    /* 5 周期 ×(+20) + 5 周期 ×(-20) = 0 净脉冲; 跨越 32000 边界没有假增量 */
    CHECK(fabsf(rpm[0]) < 0.01f, "跨高限边界正反各 100 脉冲 → 净 %.3f rpm", (double)rpm[0]);
}

/* ========== 3) 蹲姿增益调度 ========== */
static void test_posture_gain(void)
{
    printf("\n=== 蹲姿增益调度 ===\n");
    CHECK(balance_posture_gain_at(30.0f, BAL_GAIN_CROUCH_KP) == 1.0f &&
          balance_posture_gain_at(40.0f, BAL_GAIN_CROUCH_KP) == 1.0f, "≤40° 站姿倍率 1.0");
    CHECK(balance_posture_gain_at(100.0f, BAL_GAIN_CROUCH_KP) == BAL_GAIN_CROUCH_KP &&
          balance_posture_gain_at(120.0f, BAL_GAIN_CROUCH_KP) == BAL_GAIN_CROUCH_KP, "≥100° 蹲姿倍率 0.55");
    CHECK(balance_posture_gain_at(100.0f, BAL_GAIN_CROUCH_KD) == BAL_GAIN_CROUCH_KD, "≥100° D 倍率 0.50");
    CHECK(fabsf(balance_drive_gain(40, BAL_GAIN_CROUCH_KP)*18-16.2f)<1e-4f, "站姿 P");
    CHECK(fabsf(balance_drive_gain(40, BAL_GAIN_CROUCH_KD)*.9f-.7f)<1e-4f, "站姿 D");
    CHECK(balance_drive_gain(90, BAL_GAIN_CROUCH_KD)==balance_posture_gain_at(90,BAL_GAIN_CROUCH_KD), "蹲姿 D 不变");
    float kp70 = balance_posture_gain_at(70.0f, BAL_GAIN_CROUCH_KP);
    float kd70 = balance_posture_gain_at(70.0f, BAL_GAIN_CROUCH_KD);
    CHECK(fabsf(kp70 - 0.775f) < 1e-6f && fabsf(kd70 - 0.75f) < 1e-6f,
          "70° 线性过渡: KP×%.3f, KD×%.3f (期望 0.775 / 0.750)", (double)kp70, (double)kd70);
    CHECK(fabsf(balance_posture_gain_at(90.0f, BAL_GAIN_CROUCH_KP) - (1.0f - (50.0f / 60.0f) * 0.45f)) < 1e-6f,
          "90° 蹲姿(新默认) KP×%.4f", (double)balance_posture_gain_at(90.0f, BAL_GAIN_CROUCH_KP));
}

int main(void)
{
    printf("========== balance_math.h 离线测试 ==========\n");
    test_encoder_delta();
    test_rpm_window();
    test_posture_gain();
    printf("\n========== %d 通过, %d 失败 ==========\n", g_pass, g_fail);
    return g_fail == 0 ? 0 : 1;
}
