#include "terrain.h"
#include "roll_compensator.h"
#include <stdio.h>
#include <assert.h>

static float simulate(float slope, float effect, float travel, int start)
{
    roll_comp_init();
    roll_comp_set_enable(true);
    roll_comp_set_motion(travel,false);
    roll_comp_output_t o = {0};
    float offset = 0, residual = 0;
    for (int i = 0; i < 1400; i++) {
        offset += .08f * (o.right_comp - offset);
        residual = (i>=start && i<800?slope:0.f) - offset * effect;
        roll_comp_calculate(.01f, residual, &o);
        assert(o.left_comp == -o.right_comp && fabsf(o.raw_out)<=travel);
        if (i==799) {
            printf("tilt %.1f effect %.2f margin %.0f offset %d residual %.2f ",slope,effect,travel,o.right_comp,residual);
            if (effect>0) assert(fabsf(residual)<=fmaxf(1.2f,fabsf(slope)-effect*travel+.2f));
            if (effect==0) assert(fabsf(o.raw_out)<4.2f);
        }
    }
    printf("flat %.2f\n",residual);
    return residual;
}
int main(void)
{
    for (int sign=-1;sign<=1;sign+=2) {
        for(int start=0; start<=100; start+=100) for (int i=1;i<=10;i++)
            assert(fabsf(simulate(sign*i,.28f,15,start))<1.6f);
        /* 假定接地点水平间距，横滚近似等于坡面角。只验证控制逻辑与行程。 */
        const float width[] = {16,20,24,30};
        for (int w=0;w<4;w++) for (int h=1;h<=10;h++)
            for (int margin=10;margin<=15;margin+=5)
                for (int start=0;start<=100;start+=100) {
                    float tilt = sign*atan2f(h,width[w])*57.29578f;
                    printf("height %d width %.0f start %d ",h,width[w],start);
                    assert(fabsf(simulate(tilt,.28f,margin,start)) < 1.6f);
                }
        simulate(sign*10,0,15,100);
        simulate(sign*10,.28f,10,100);
        assert(terrain_ramp(0,sign*24,1,1.2f)==sign);
        assert(terrain_ramp(sign*.5f,-sign*24,1,1.2f)==0);
        assert(terrain_lean(8*sign,0)==8*sign);
        assert(fabsf(terrain_lean(8*sign,1))<2.21f);
    }
}
