#include "hold_control.h"
#include "gravity_rates.h"
#include <assert.h>
#include <stdio.h>
int main(void)
{
    for(int side=-1;side<=1;side+=2){
        hold_state_t s={0};
        float anchor=3.f;
        for(int i=0;i<500;i++) {
            anchor=hold_anchor(anchor,side*i*.1f,0,true);
            assert(anchor==3.f);
        }
        assert(hold_anchor(anchor,side*5,24,true)==side*5);
        assert(hold_anchor(anchor,0,0,false)==0);
        for(int i=0;i<1000;i++) hold_trim(&s,.01f,side*10,8,0,0,40,true);
        assert(s.bias==0);
        for(int i=0;i<1000;i++) hold_trim(&s,.01f,side*10,0,0,0,40,true);
        assert(fabsf(s.bias-1.65f*side)<1e-4f);
        assert(hold_trim(&s,.01f,side*10,0,0,0,90,true)==0);
        assert(hold_steer(&s,side*50,.01f,true)*side>0);
        assert(hold_steer(&s,side*500,.01f,true)*side==12);
        assert(hold_steer(&s,side*50,.01f,false)==0 && s.heading==0);
        assert(hold_drive(-95*side,side*48,side*48)==-95*side);
        assert(hold_drive(95*side,side*260,0)==95*side);
        assert(fabsf(hold_drive(-95*side,side*260,0)+33.25f*side)<.001f);
        for(int roll=-25;roll<=25;roll+=5) {
            float ax=sinf(roll*.01745329252f),ay=sinf(-10*.01745329252f),az=sqrtf(1-ax*ax-ay*ay);
            gravity_rates_t g=gravity_rates(-10,roll,side*ax*90,side*ay*90,side*az*90);
            assert(fabsf(g.pitch)<.001f && fabsf(g.roll)<.001f && fabsf(g.yaw-side*90)<.001f);
        }
    }
    puts("hold / yaw / per-wheel drive checks passed");
}
