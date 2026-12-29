#ifndef HOLD_CONTROL_H
#define HOLD_CONTROL_H
#include <stdbool.h>
#include <math.h>

typedef struct {
    float bias, quiet, heading;
    float half_period, vibration, vibration_hold;
    int pose, polarity, reversals;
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
static inline float hold_steer(hold_state_t *s, float rate, float dt, bool straight, bool reliable)
{
    if (!straight || !isfinite(rate)) {
        s->heading = 0.f;
        return 0.f;
    }
    if (!reliable) {
        s->heading *= .5f/(.5f+dt);
        return 0.f;
    }
    if (fabsf(rate)<1.5f) rate=0.f;
    s->heading = fminf(10.f,fmaxf(-10.f,(s->heading + dt*rate)*1.5f/(1.5f+dt)));
    return fminf(12.f,fmaxf(-12.f,.18f*rate + .7f*s->heading));
}

/* 连续三次 30–75 ms 半周期反向才降低 D，单次推扰和大倾角保留原阻尼。 */
static inline float hold_damping(hold_state_t *s, float gyro, float pitch, float dt)
{
    s->half_period += dt;
    if (s->half_period > .075f || fabsf(pitch) >= 5.f) {
        s->polarity = s->reversals = 0;
    }
    int sign = gyro > 20.f ? 1 : gyro < -20.f ? -1 : 0;
    if (sign && sign != s->polarity) {
        if (s->polarity && s->half_period >= .029f) {
            if (s->reversals < 3) ++s->reversals;
        } else s->reversals = 0;
        s->polarity = sign;
        s->half_period = 0.f;
    }
    /* 连续振荡短暂漏检时保持 120 ms，大倾角立即退出。 */
    if (fabsf(pitch) >= 5.f) s->vibration_hold = s->vibration = 0.f;
    else if (s->reversals == 3) s->vibration_hold = .12f;
    else s->vibration_hold = fmaxf(0.f,s->vibration_hold-dt);
    float active = s->vibration_hold > 0.f ? 1.f : 0.f;
    s->vibration += (active-s->vibration)*dt/((active ? .06f : .16f)+dt);
    float upright = fminf(1.f,fmaxf(0.f,(5.f-fabsf(pitch))*.5f));
    return 1.f-.28f*s->vibration*upright;
}

/* 只削减较快一侧超出目标差速的同向驱动，追赶车身和反向制动保留。 */
static inline float hold_drive(float out, float speed, float target, float residual,
                               float pitch, float gyro)
{
    if (out*speed >= 0.f) return out;
    float dir = copysignf(1.f,speed);
    float excess = fabsf(speed) - fmaxf(0.f,dir*target);
    float x = fminf(1.f,fmaxf(0.f,(fminf(excess,dir*residual)-35.f)/80.f));
    float catch_angle = fmaxf(-dir*pitch,-dir*(pitch+.04f*gyro));
    float upright = fminf(1.f,fmaxf(0.f,(3.f-catch_angle)*.5f));
    return out*(1.f-.65f*x*x*(3.f-2.f*x)*upright);
}
#endif
