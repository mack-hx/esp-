#include <roll_compensator.h>
#include "terrain.h"
#include <stdio.h>
#include <assert.h>
int main(void){
  puts("cm,side,pose_deg,ramp_s,peak_roll_deg,max_leg_delta_deg,max_change_per_tick_deg,flat_roll_deg");
  for(int h=1;h<=10;++h) for(int side=-1;side<=1;side+=2)
    for(int margin=10;margin<=15;margin+=5) for(int ticks=50;ticks<=400;ticks*=2){
      roll_comp_init();roll_comp_set_enable(true);roll_comp_set_motion(margin,false);
      roll_comp_output_t o={0};float peak=0,delta=0,change=0,x=0,roll=0;
      for(int k=-100;k<2*ticks+1100;k++){
         float ramp=fminf(1,fmaxf(0,fminf((float)k/ticks,(float)(2*ticks+300-k)/ticks)));
         x+=.08f*(o.right_comp-x);
         float d=2*x*8/90;
         roll=(asinf(h*ramp*side/hypotf(21.5f,d))-atan2f(d,21.5f))*57.29578f;
         int prev=o.right_comp;
         roll_comp_calculate(.01f,roll,&o);
         peak=fmaxf(peak,fabsf(roll));
         delta=fmaxf(delta,fabsf(2.f*o.right_comp));
         change=fmaxf(change,fabsf((float)(o.right_comp-prev)));
         assert(o.right_comp==-o.left_comp && change<=1 && delta<=2*margin);
      }
      printf("%d,%d,%d,%.1f,%.2f,%.0f,%.0f,%.2f\n",h,side,margin==10?40:90,ticks*.01,peak,delta,change,roll);
      assert(fabsf(roll)<1.6f);
    }
}
