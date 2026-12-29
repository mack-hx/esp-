/** @file test_terrain_geometry_pc.c
 *  @brief 两侧接地面高度差的准静态几何近似，未模拟轮地受力或俯仰动力学。
 */
#include "roll_compensator.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>

#define TRACK_CM 21.5f
#define TRAVEL_CM 8.f
#define RAD_DEG 57.29577951f

/* 轮轴高度差 h = 轮距 sin(横滚) + 腿长差 cos(横滚)。 */
static float angle(float h, float delta)
{
    return RAD_DEG * (asinf(h / hypotf(TRACK_CM,delta)) - atan2f(delta,TRACK_CM));
}

static float simulate(int h, int start, int margin)
{
    float drive=0, tilt=0;
    roll_comp_output_t o={0};
    roll_comp_init();
    roll_comp_set_enable(true);
    roll_comp_set_motion(margin,false);
    for (int i=0; i<1600; ++i) {
        /* 假定 30°～120° 线性覆盖单腿全部垂直行程。 */
        drive += .08f * (o.right_comp - drive);
        float delta = 2 * drive * TRAVEL_CM / 90.f;
        tilt = angle(i < start || i >= 950 ? 0 : h, delta);
        roll_comp_calculate(.01f,tilt,&o);
        assert(isfinite(tilt) && o.left_comp == -o.right_comp);
        assert(fabsf(o.raw_out) <= margin);
        if (i==949) {
            assert(tilt*h >= -.1f && fabsf(tilt)<fabsf(angle(h,0)));
            printf("%d,%d,%d,%.2f,%d,%.2f,%.2f,%.2f\n",h,start,margin,
                angle(h,0),o.right_comp,delta,tilt,
                angle(h,copysignf(fminf(fabsf((float)h),TRAVEL_CM),h)));
        }
    }
    assert(fabsf(tilt) < 1.6f);
    return tilt;
}

int main(void)
{
    puts("step_cm,start_tick,margin_deg,initial_deg,right_deg,delta_cm,roll_deg,ideal_full_travel_deg");
    for (int h=1;h<=10;h++) for (int start=0;start<=100;start+=100)
        for (int margin=10;margin<=15;margin+=5) {
            float a=simulate(h,start,margin);
            float b=simulate(-h,start,margin);
            assert(fabsf(a+b) < .001f);
        }
}
