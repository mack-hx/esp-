/** @file roll_compensator.c
 *  @brief 左右腿横滚调平，输出为逻辑角度差动量。
 */
#include "roll_compensator.h"
#include <math.h>

static bool enabled, paused;
static float filtered, offset, settling, margin = ROLL_COMP_MAX;
static float start_error, start_offset;
static int direction;

void roll_comp_reset(void)
{
    filtered = offset = settling = 0;
    direction = 0;
    paused = false;
    margin = ROLL_COMP_MAX;
}

void roll_comp_init(void)
{
    roll_comp_reset();
    enabled = false;
}

void roll_comp_set_enable(bool enable)
{
    enabled = enable;
}

bool roll_comp_is_enabled(void)
{
    return enabled;
}

void roll_comp_set_motion(float travel, bool hold)
{
    margin = fminf(ROLL_COMP_MAX, fmaxf(0.f, travel));
    paused = hold;
}

void roll_comp_calculate(float dt, float roll, roll_comp_output_t *out)
{
    if (!out) return;
    if (!(dt > 0.f) || !isfinite(dt)) dt = .01f;
    dt = fminf(dt, .05f);
    if (!enabled || !isfinite(roll) || fabsf(roll) >= ROLL_FAULT_ANGLE) {
        settling = filtered = 0;
        direction = 0;
        offset -= copysignf(fminf(fabsf(offset), ROLL_RELEASE_PER_S * dt), offset);
    } else if (!paused) {
        float previous = filtered;
        filtered += dt / (.14f + dt) * (roll - filtered);
        bool rising = fabsf(filtered) - fabsf(previous) > 3.f * dt;
        settling = fminf(.60f, settling + dt);
        float error = fabsf(filtered);
        float band = fabsf(offset) < .01f ? 1.5f : ROLL_DEADZONE;
        if (rising && error > band) {
            /* 抬放中先等输入稳定，避免把地形变化算作腿部响应。 */
            if (error > start_error + 1.5f) direction = 0;
        } else if (settling >= .60f && error > band) {
            int sign = filtered > 0 ? 1 : -1;
            bool returning = sign * offset < 0;
            if (sign != direction || returning) {
                direction = sign;
                start_offset = offset;
                start_error = error;
            }
            /* 每段只按持续减小的残差放行后续行程。无响应时保持，反向始终可退。 */
            bool advance = fabsf(offset - start_offset) < 4.f;
            if (!advance && error <= start_error - .4f) {
                start_offset = offset;
                start_error = error;
                advance = true;
            }
            if (returning || advance) {
                float rate = fminf(returning ? ROLL_RELEASE_PER_S : ROLL_SLEW_PER_S,
                                    2.5f * (error - ROLL_DEADZONE));
                float next = offset + sign * rate * dt;
                offset = returning && next * offset <= 0.f ? 0.f : next;
            }
        }
    }
    offset = fmaxf(-margin, fminf(margin, offset));
    out->raw_out = offset;
    out->roll_angle = filtered;
    out->right_comp = (int8_t)lrintf(offset);
    out->left_comp = -out->right_comp;
}
