#ifndef HOLD_CONTROL_H
#define HOLD_CONTROL_H
#include <stdbool.h>
#include <math.h>

typedef struct {
    float bias, quiet, heading;
    int pose;
} hold_state_t;

/* 锚点只在非平衡或有行驶目标时跟随。 */
static inline float hold_anchor(float anchor, float position, float target, bool active)
{
    return (!active || target != 0.f) ? position : anchor;
}

/* 静止时慢速估计支撑偏差。换姿、重新行驶时释放，不写入标定表。 */
static inline float hold_trim(hold_state_t *s, float dt, float err, float speed,
                              float gyro, float roll, int pose, bool parked)
{
    if (s->pose != pose) {
        s->pose = pose;
        s->bias = s->quiet = 0.f;
        return 0.f;
    }
    if (!parked) {
        s->quiet = 0.f;
        s->bias *= .35f/(.35f+dt);
        return s->bias;
    }
    bool quiet = fabsf(speed)<2.5f && fabsf(gyro)<15.f && fabsf(roll)<3.f;
    s->quiet = quiet ? fminf(.4f,s->quiet+dt) : 0.f;
    float threshold = pose < 70 ? .5f : 1.5f;
    if (s->quiet >= .4f && fabsf(err)>threshold) {
        float rate = fminf(.28f,fmaxf(-.28f,.065f*err));
        s->bias = fminf(1.65f,fmaxf(-1.65f,s->bias+dt*rate));
    }
    if (fabsf(roll)>4.f) s->bias *= .6f/(.6f+dt);
    return s->bias;
}

/* 左转为正，左轮加速产生右转。转弯和静止时不累计航向。 */
static inline float hold_steer(hold_state_t *s, float rate, float dt, bool straight)
{
    if (!straight || !isfinite(rate)) {
        s->heading = 0.f;
        return 0.f;
    }
    if (fabsf(rate)<1.5f) rate=0.f;
    s->heading = fminf(10.f,fmaxf(-10.f,(s->heading + dt*rate)*1.5f/(1.5f+dt)));
    return fminf(12.f,fmaxf(-12.f,.18f*rate + .7f*s->heading));
}

/* 同向超速时平滑减少继续加速的扭矩，反向制动不衰减。 */
static inline float hold_drive(float out, float speed, float target)
{
    if (out*speed >= 0.f) return out;
    float excess = fabsf(speed) - fmaxf(0.f,copysignf(1.f,speed)*target);
    float x=fminf(1.f,fmaxf(0.f,(excess-35.f)/80.f));
    return out*(1.f-.65f*x*x*(3.f-2.f*x));
}
#endif
