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
#endif
