#ifndef GRAVITY_RATES_H
#define GRAVITY_RATES_H
#include <math.h>
/* ax、ay 为单位重力向量的两个分量，正常直立区 az 正。
 * 角速率由重力方向导数 g × ω 投影到两个倾角，航向取竖直分量。 */
typedef struct {float pitch,roll,yaw;} gravity_rates_t;
static inline gravity_rates_t gravity_rates(float pitch,float roll,float gx,float gy,float gz)
{
    float ax=sinf(roll*.01745329252f), ay=sinf(pitch*.01745329252f);
    float az=sqrtf(fmaxf(0.f,1.f-ax*ax-ay*ay));
    gravity_rates_t v={
        (az*gx-ax*gz)/sqrtf(fmaxf(.25f,1.f-ay*ay)),
        (ay*gz-az*gy)/sqrtf(fmaxf(.25f,1.f-ax*ax)),
        ax*gx+ay*gy+az*gz
    };
    return v;
}
#endif
