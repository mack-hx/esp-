/**
 * @file sim_control_pc.c
 * @brief 站立/回位闭环仿真 (PC 上 gcc 直接跑, 不烧硬件, 不计入通过/失败门禁)
 *
 * 与 test_lqr_pc.c 的区别: 更贴近固件 balance.c 的执行链
 *   - 平衡增益按腿角调度 (balance_posture_gain_at: 40° 满增益, 100° KP×0.55/KD×0.50)
 *   - 位置环输出按固件限幅 ±LQR_LEAN_MAX (8°), 可选叠加位置积分
 *   - 平衡输出经 ±95% 限幅后做 int8 截断 (对应 balance.c 的 (int8_t)out_a)
 *   - 采样 10 ms, 执行延迟取辨识模型的 20/15/15 ms
 * 被控对象是 test_lqr_pc.c 同款 40°/70°/100° 辨识模型 (logs/data/id_leg*_handsoff*.csv)。
 *
 * 输出三组 (均为 kd = LQR_KD = 0.90, 位置增益默认 LQR_KX/LQR_KV/LQR_AMAX):
 *   A 起势: 3° 初始倾斜, 10 s, 标称 + 增益 ±30% + 延迟 +5 ms
 *   B 轻推回位: 初始速度 10 cm/s, 15 s, 积分 关/开
 *   C 6 cm 偏移回位: 15 s, 积分 关/开
 *   D 蹲姿外环补偿实验: 位置环倾角指令乘以 lean_boost (仅仿真候选, 固件未实现)
 * settle = 最后一次进入稳态 (|位置误差|<0.5 cm, |倾角|<0.5°, |速度|<2 cm/s, |角速度|<15°/s)
 *          并保持到结束的时刻; -1 表示结束时未进入稳态。
 * overshoot = 位置误差越过 ±0.3 cm 后方向反转的次数。
 * tailP2P = 最后 4 s 倾角峰峰值。
 * 仿真无静摩擦/齿隙/舵机回差, 数值只用于相对比较和方向判断。
 *
 * 编译运行:
 *   cd 0.49
 *   gcc -std=c99 -Wall -Wextra -DPARAM_OFFLINE_TEST test/sim_control_pc.c \
 *       main_car/user/pid/lqr.c main_car/user/pid/pid.c \
 *       -o /tmp/sim_control_pc -I test -I main_car/user/pid \
 *       -I main_car/user/param -I main_car/user/control -lm
 *   /tmp/sim_control_pc
 */

#include <stdio.h>
#include <math.h>
#include <stdbool.h>
#include <string.h>

#include "lqr.h"
#include "param.h"
#include "balance_math.h"

/* lqr.c 的 D 项走参数表; 离线返回 lqr.h 默认值 (与 param.c 默认一致: lqr_kd=0.9) */
float param_get_float(param_id_t id)
{
    switch (id) {
    case PARAM_LQR_KD:   return LQR_KD;
    case PARAM_LQR_KX:   return -LQR_KX;
    case PARAM_LQR_KV:   return -LQR_KV;
    case PARAM_LQR_AMAX: return LQR_AMAX;
    default:             return 0.0f;
    }
}

typedef struct {
    const char *name;
    float avv, avp, avo, aov, aop, aoo, bv, bo;
    int delay_ms;
    float leg_deg;
} model_t;

static const model_t k_models[3] = {
    {"40deg",  -14.715f, -11.253f, 2.529f, -14.262f, 105.570f, -33.707f, -0.937f, -65.782f, 20, 40.0f},
    {"70deg",  -16.439f, -10.511f, 2.540f, -95.468f, 139.374f, -16.808f, -0.661f, -61.395f, 15, 70.0f},
    {"100deg", -15.207f, -12.848f, 2.117f, -93.570f, 158.050f, -20.873f, -0.321f, -79.737f, 15, 100.0f},
};

#define POS_SCALE   (8.0f / 3.0f)   /* 模型位置/速度单位 → 真实 cm / (cm/s) */
#define SIM_DT      0.0001f
#define CTRL_STEPS  100             /* 10 ms 控制周期 */
#define RING_LEN    1024
#define U_LIMIT     95.0f

typedef struct {
    float kp_scale, kd_scale;
    float kx, kv, amax;
    int use_i;
    float lean_boost;   /* 位置环倾角指令倍率, 固件当前恒为 1.0 */
    float b_scale;
    int delay_ms;
} cfg_t;

typedef struct {
    bool ok;
    float peak_u;
    float final_pitch, final_pos_cm, final_vel;
    int overshoots;
    float settle_t;
    float max_pitch, max_err;
    float tail_p2p_pitch;
} res_t;

static res_t run(const model_t *m, cfg_t c, const float x0[4], float seconds)
{
    res_t r;
    memset(&r, 0, sizeof(r));
    r.ok = true;
    r.settle_t = -1.0f;

    double x[4] = {x0[0], x0[1], x0[2], x0[3]};
    static float ubuf[RING_LEN];
    int delay_steps = c.delay_ms * 10;
    int n_steps = (int)(seconds / SIM_DT);
    int tail_from = n_steps - (int)(4.0f / SIM_DT);
    float u_cmd = 0.0f;
    float minp = 1e9f, maxp = -1e9f;
    int last_sign = 0;

    lqr_set_pos_gains(c.kx, c.kv, c.amax);
    lqr_pos_integral_reset();

    for (int n = 0; n < n_steps; n++) {
        if (n % CTRL_STEPS == 0) {
            float err = -(float)x[0] * POS_SCALE;
            float vel = (float)x[1] * POS_SCALE;
            float lean = lqr_pos_lean(err, vel);
            if (c.use_i) lean += lqr_pos_integral(0.01f, err, vel);
            lean *= c.lean_boost;
            if (lean >  LQR_LEAN_MAX) lean =  LQR_LEAN_MAX;
            if (lean < -LQR_LEAN_MAX) lean = -LQR_LEAN_MAX;

            float pitch_err = (float)x[2] + lean;
            float u = c.kp_scale * LQR_KP * pitch_err + c.kd_scale * LQR_KD * (float)x[3];
            if (u >  U_LIMIT) u =  U_LIMIT;
            if (u < -U_LIMIT) u = -U_LIMIT;
            u_cmd = (float)(int)u;          /* int8 截断 (向零) */

            float a = fabsf(err);
            if (a > r.max_err) r.max_err = a;
            int sgn = (err > 0.3f) ? 1 : (err < -0.3f ? -1 : 0);
            if (sgn && last_sign && sgn != last_sign) r.overshoots++;
            if (sgn) last_sign = sgn;

            bool calm = (fabsf(err) < 0.5f && fabsf((float)x[2]) < 0.5f &&
                         fabsf(vel) < 2.0f && fabsf((float)x[3]) < 15.0f);
            if (!calm) r.settle_t = -1.0f;
            else if (r.settle_t < 0.0f) r.settle_t = n * SIM_DT;
        }
        ubuf[n % RING_LEN] = u_cmd;
        float u = (n >= delay_steps) ? ubuf[(n - delay_steps) % RING_LEN] : 0.0f;

        double dv = m->avv * x[1] + m->avp * x[2] + m->avo * x[3] + m->bv * c.b_scale * u;
        double dw = m->aov * x[1] + m->aop * x[2] + m->aoo * x[3] + m->bo * c.b_scale * u;
        x[0] += x[1] * SIM_DT;
        x[1] += dv * SIM_DT;
        x[2] += x[3] * SIM_DT;
        x[3] += dw * SIM_DT;

        if (fabs(x[2]) > 30.0 || fabs(x[0]) > 200.0 || !isfinite(x[0] + x[1] + x[2] + x[3])) {
            r.ok = false;
            break;
        }
        if (fabsf((float)x[2]) > r.max_pitch) r.max_pitch = fabsf((float)x[2]);
        if (fabsf(u) > r.peak_u) r.peak_u = fabsf(u);
        if (n >= tail_from) {
            if (x[2] < minp) minp = (float)x[2];
            if (x[2] > maxp) maxp = (float)x[2];
        }
    }
    r.final_pitch = (float)x[2];
    r.final_pos_cm = (float)x[0] * POS_SCALE;
    r.final_vel = (float)x[1] * POS_SCALE;
    r.tail_p2p_pitch = (maxp > minp) ? (maxp - minp) : 0.0f;
    return r;
}

static cfg_t base_cfg(const model_t *m)
{
    cfg_t c;
    c.kp_scale = balance_posture_gain_at(m->leg_deg, BAL_GAIN_CROUCH_KP);
    c.kd_scale = balance_posture_gain_at(m->leg_deg, BAL_GAIN_CROUCH_KD);
    c.kx = -LQR_KX;
    c.kv = -LQR_KV;
    c.amax = LQR_AMAX;
    c.use_i = 0;
    c.lean_boost = 1.0f;
    c.b_scale = 1.0f;
    c.delay_ms = m->delay_ms;
    return c;
}

/* D: 固定腿角, 只改位置环倾角指令倍率, 看轻推/偏移回位与扰动下的表现 */
static void lean_boost_sweep(const model_t *m, const float x0[4], float seconds,
                             const char *tag, int *fail)
{
    static const float k_boost[] = {1.0f, 1.25f, 1.5f, 1.8f, 2.0f};
    for (unsigned i = 0; i < sizeof(k_boost) / sizeof(k_boost[0]); i++) {
        for (int p = 0; p < 3; p++) {
            cfg_t c = base_cfg(m);
            c.lean_boost = k_boost[i];
            if (p == 1) c.b_scale = 0.7f;
            if (p == 2) c.b_scale = 1.3f;
            res_t r = run(m, c, x0, seconds);
            if (!r.ok) (*fail)++;
            printf("  %-6s %-6s boost=%.2f gain×%.1f: ok=%d peakU=%5.1f%% settle=%6.2fs "
                   "overshoot=%d final pos %+6.2f cm pitch %+5.2f° tailP2P=%.2f°\n",
                   m->name, tag, (double)k_boost[i], (double)c.b_scale, r.ok, (double)r.peak_u,
                   (double)r.settle_t, r.overshoots, (double)r.final_pos_cm,
                   (double)r.final_pitch, (double)r.tail_p2p_pitch);
        }
    }
}

int main(void)
{
    int fail = 0;
    const float tilt[4] = {0.0f, 0.0f, 3.0f, 0.0f};
    const float push[4] = {0.0f, 10.0f / POS_SCALE, 0.0f, 0.0f};
    const float off[4]  = {6.0f / POS_SCALE, 0.0f, 0.0f, 0.0f};

    printf("=== A. 起势 (3° 初始倾斜, 10 s, kd=%.2f, 无位置积分) ===\n", (double)LQR_KD);
    for (int i = 0; i < 3; i++) {
        const model_t *m = &k_models[i];
        cfg_t c = base_cfg(m);
        for (int p = 0; p < 4; p++) {
            cfg_t cc = c;
            if (p == 1) cc.b_scale = 1.3f;
            if (p == 2) cc.b_scale = 0.7f;
            if (p == 3) cc.delay_ms = c.delay_ms + 5;
            res_t r = run(m, cc, tilt, 10.0f);
            if (!r.ok) fail++;
            printf("  %-6s kp×%.3f kd×%.3f gain×%.1f delay %2dms: ok=%d peakU=%5.1f%% "
                   "final pitch %+6.2f° pos %+6.2f cm | settle=%.2fs overshoot=%d tailP2P=%.2f°\n",
                   m->name, (double)c.kp_scale, (double)c.kd_scale, (double)cc.b_scale, cc.delay_ms,
                   r.ok, (double)r.peak_u, (double)r.final_pitch, (double)r.final_pos_cm,
                   (double)r.settle_t, r.overshoots, (double)r.tail_p2p_pitch);
        }
    }

    printf("\n=== B. 轻推回位 (初始速度 10 cm/s, 15 s, kd=%.2f) ===\n", (double)LQR_KD);
    for (int i = 2; i >= 0; i--) {
        const model_t *m = &k_models[i];
        for (int use_i = 0; use_i < 2; use_i++) {
            cfg_t c = base_cfg(m);
            c.use_i = use_i;
            res_t r = run(m, c, push, 15.0f);
            if (!r.ok) fail++;
            printf("  %-6s 积分=%d: ok=%d peakU=%5.1f%% settle=%.2fs overshoot=%d "
                   "final pos %+6.2f cm pitch %+5.2f° tailP2P=%.2f°\n",
                   m->name, use_i, r.ok, (double)r.peak_u, (double)r.settle_t, r.overshoots,
                   (double)r.final_pos_cm, (double)r.final_pitch, (double)r.tail_p2p_pitch);
        }
    }

    printf("\n=== C. 6 cm 偏移回位 (15 s, kd=%.2f) ===\n", (double)LQR_KD);
    for (int i = 2; i >= 0; i--) {
        const model_t *m = &k_models[i];
        for (int use_i = 0; use_i < 2; use_i++) {
            cfg_t c = base_cfg(m);
            c.use_i = use_i;
            res_t r = run(m, c, off, 15.0f);
            if (!r.ok) fail++;
            printf("  %-6s 积分=%d: ok=%d peakU=%5.1f%% settle=%.2fs overshoot=%d "
                   "final pos %+6.2f cm pitch %+5.2f° tailP2P=%.2f°\n",
                   m->name, use_i, r.ok, (double)r.peak_u, (double)r.settle_t, r.overshoots,
                   (double)r.final_pos_cm, (double)r.final_pitch, (double)r.tail_p2p_pitch);
        }
    }

    printf("\n发散次数: %d\n", fail);

    printf("\n=== D. 蹲姿外环补偿实验 (仅仿真候选, 固件 lean_boost=1.0 未改) ===\n");
    for (int i = 2; i >= 0; i--) {
        const model_t *m = &k_models[i];
        lean_boost_sweep(m, push, 15.0f, "轻推", &fail);
        lean_boost_sweep(m, off, 15.0f, "6cm", &fail);
    }
    printf("\n发散次数(含 D): %d\n", fail);
    return fail == 0 ? 0 : 1;
}
