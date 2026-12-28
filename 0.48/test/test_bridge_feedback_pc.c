/** @brief 固定输入回放：输出仅代表舵机通道和俯仰目标约束。 */
#include <assert.h>
#include <stdio.h>
#include "terrain.h"
#include "roll_compensator.h"

int main(void)
{
    for (int side=-1;side<=1;side+=2) {
        roll_comp_init();
        roll_comp_set_enable(true);
        roll_comp_output_t o={0};
        for(int i=0;i<200;i++) roll_comp_calculate(.01f,side*6.f,&o);
        int ch1 = 90+terrain_pwm_delta(o.left_comp);
        int ch2 = 90+terrain_pwm_delta(o.right_comp);
        assert(ch1+ch2==180 && (ch1-ch2)*side>0);
        assert(terrain_pwm_delta(0)==0);
        assert(terrain_speed_error(side*48,0,side*48,0)==0);
        assert(terrain_speed_error(0,side*96,0,side*96)==0);
        assert(terrain_speed_error(side*150,side*300,0,0)==1);
        assert(terrain_pitch_limit(side*10,1,1,1)==side);
        assert(terrain_pitch_limit(side*2,0,0,1)==side*2);
        assert(terrain_pitch_limit(side*10,1,0,1)==side*3.5f);
    }
    float t,roll,left,right,speed,diff,target,turn,pitch,weight=0,err=0,dt;
    int state;
    puts("sec,roll_deg,original_ch1,original_ch2,mirrored_ch1,mirrored_ch2,measured_rpm,target_rpm,old_pitch_cmd,bounded_old_cmd");
    while(scanf("%f%f%f%f%f%f%f%f%f%f%d",&t,&roll,&left,&right,&speed,&diff,&target,&turn,&pitch,&dt,&state)==11) {
        if(state!=2) {weight=err=0;continue;}
        dt*=.001f;
        weight=terrain_weight(weight,roll,left-right,dt);
        err=terrain_follow_error(err,terrain_speed_error(speed,diff,target,turn),dt);
        float w=fminf(fabsf(target)/10,1);
        float y=terrain_pitch_limit(pitch,weight,err,w*w*(3-2*w));
        float center=.5f*(left+right);
        printf("%.3f,%.2f,%.0f,%.0f,%.0f,%.0f,%.1f,%.1f,%.2f,%.2f\n",
           t,roll,left,right,center+terrain_pwm_delta(left-center),center+terrain_pwm_delta(right-center),speed,target,pitch,y);
    }
}
