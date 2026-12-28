#ifndef BALANCE_TERRAIN_H
#define BALANCE_TERRAIN_H
#include <math.h>

/* 横滚扰动时逐步降低里程回位权重，腿高差维持时保留部分位置反馈。 */
static inline float terrain_weight(float previous, float roll, float leg_diff, float dt)
{
    float tilt = (fabsf(roll) - 1.5f) / 3.f;
    float wanted = fmaxf(0.f, fminf(1.f, fmaxf(tilt, fabsf(leg_diff)/12.f)));
    return previous + dt / (dt + (wanted > previous ? .08f : .6f)) * (wanted - previous);
}

/* 横坡上避免轮速突变把停车俯仰目标推到大角度。 */
static inline float terrain_lean(float lean, float weight)
{
    return lean + weight * (2.2f * tanhf(lean / 2.2f) - lean);
}

/* 反向指令先降至零，前进后退使用相同的起步斜率。 */
static inline float terrain_ramp(float cur, float target, float up, float down)
{
    if (cur * target < 0.f) target = 0.f;
    float step = fabsf(target) > fabsf(cur) ? up : down;
    return cur + fminf(step, fmaxf(-step, target - cur));
}
/* 本车控制通道与横滚补偿的物理侧相反。仅转换差动，不改变基础姿态。 */
static inline int terrain_pwm_delta(int leg_delta)
{
    return -leg_delta;
}

/* 用平均轮速误差及扣除转向指令后的单轮偏差量化轮速异常。 */
static inline float terrain_speed_error(float speed, float diff, float target, float turn)
{
    float error = fabsf(speed-target) + .5f*fabsf(diff-turn);
    float x = fmaxf(0.f, fminf(1.f, (error-25.f)/55.f));
    return x*x*(3.f-2.f*x);
}

/* 异常持续时减弱轮速对俯仰的拉动，恢复时缓慢解除。 */
static inline float terrain_follow_error(float previous, float error, float dt)
{
    return fmaxf(error, previous * (.35f / (.35f + dt)));
}

/* 只约束外环，保留俯仰内环的角度和角速度反馈。 */
static inline float terrain_pitch_limit(float pitch, float terrain, float error, float walk)
{
    float ordinary = 8.f + 2.f*walk;
    float slope = 2.2f + 1.3f*walk;
    float cap = ordinary + terrain*(slope-ordinary);
    cap += error*(1.f-cap);
    return fminf(cap, fmaxf(-cap,pitch));
}
#endif
