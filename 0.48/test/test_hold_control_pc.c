#include "hold_control.h"
#include "terrain.h"
#include "gravity_rates.h"
#include <assert.h>
#include <stdio.h>
int main(void)
{
    for(int side=-1;side<=1;side+=2){
        hold_state_t s={0};
        for(int rpm=72;rpm<=96;rpm+=24){
            float v=side*rpm, lean=-side*2.f;
            assert(terrain_approach(lean,v,v, v,0,0)==lean);
            assert(terrain_approach(lean,v,v-side*20,v,0,0)==-side*1.25f);
            assert(terrain_approach(lean,v,v+side*20,v,0,0)==lean);
            assert(terrain_approach(lean,v,v-side*20,v,24,0)==lean);
            assert(terrain_approach(lean,v,v-side*20,v,0,6)==lean);
            assert(terrain_approach(lean,v,v-side*20,0,0,0)==lean);
            assert(terrain_approach(lean,-v,-v-side*20,v,0,0)==lean);
            assert(terrain_approach(-lean,v,v-side*20,v,0,0)==-lean);
            assert(terrain_approach(-.2f*side,v,v-side*20,v,0,0)==0);
            assert(terrain_approach(lean,v,v-side*20,48*side,0,0)==lean);
        }
        float step=terrain_handoff(side*2.27f,-side*.95f,.01f,.18f,3,1,-22);
        assert(fabsf(step-side*1.92f)<.001f);
        assert(terrain_handoff(0,4,.01f,.18f,6,0,0)==4);
        assert(terrain_handoff(0,4,.01f,.18f,0,60,0)==4);
        assert(terrain_handoff(0,4,.01f,.18f,0,0,120)==4);
        assert(terrain_handoff(0,4,.01f,0,0,0,0)==4);
        assert(terrain_brake_limit(side*6,0,1,1,side*15,-side*48,0,0,0)==side*3.5f);
        assert(terrain_brake_limit(side*6,0,1,1,0,-side*48,0,0,0)==side*3.5f);
        assert(terrain_brake_limit(side*6,0,1,1,0,-side*48,25,0,0)==side);
        assert(terrain_brake_limit(side*6,0,1,1,0,-side*48,0,0,7)==side);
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
        assert(hold_steer(&s,side*50,.01f,true,true)*side>0);
        assert(hold_steer(&s,side*500,.01f,true,true)*side==12);
        float heading=s.heading;
        assert(hold_steer(&s,side*50,.01f,true,false)==0);
        assert(s.heading*heading>0 && fabsf(s.heading)<fabsf(heading));
        assert(hold_steer(&s,side*50,.01f,false,true)==0 && s.heading==0);
        assert(hold_drive(-95*side,side*48,side*48,0,0,0)==-95*side);
        assert(hold_drive(95*side,side*260,0,side*250,0,0)==95*side);
        assert(hold_drive(-95*side,side*105,0,side*3,0,0)==-95*side);
        assert(hold_drive(-95*side,side*150,0,-side*130,0,0)==-95*side);
        assert(hold_drive(-95*side,side*150,0,side*130,-side*4,0)==-95*side);
        assert(hold_drive(-95*side,side*150,0,side*130,0,-side*90)==-95*side);
        assert(fabsf(hold_drive(-95*side,side*260,0,side*240,0,0)+33.25f*side)<.001f);
        for(int i=0;i<100;i++) assert(hold_damping(&s,i<50?70:-70,0,.01f)==1.f);
        float gain=1.f;
        for(int i=0;i<80;i++) gain=hold_damping(&s,(i/5)%2?70:-70,0,.01f);
        assert(gain>=.72f && gain<.74f);
        for(int i=0;i<12;i++) assert(hold_damping(&s,0,0,.01f)<.74f);
        assert(terrain_brake_limit(side*6,0,1,0,side*120,0,0,0,0)==side*4);
        assert(terrain_brake_limit(side*6,0,1,1,side*120,-side*30,0,0,0)==side*4);
        assert(terrain_brake_limit(side*6,0,1,1,side*120,side*120,0,0,0)==side);
        assert(terrain_brake_limit(side*6,0,1,0,-side*120,0,0,0,0)==side);
        assert(terrain_brake_limit(side*6,0,1,0,side*120,0,side*30,0,0)==side);
        assert(terrain_brake_limit(side*6,0,1,0,side*120,0,0,side*8,0)==side);
        assert(terrain_brake_limit(side*6,1,1,0,side*120,0,0,0,side*7)==side);
        assert(hold_damping(&s,70,6,.01f)==1.f);
        for(int i=0;i<100;i++) gain=hold_damping(&s,0,0,.01f);
        assert(gain>.999f);
        for(int roll=-25;roll<=25;roll+=5) {
            float ax=sinf(roll*.01745329252f),ay=sinf(-10*.01745329252f),az=sqrtf(1-ax*ax-ay*ay);
            gravity_rates_t g=gravity_rates(-10,roll,side*ax*90,side*ay*90,side*az*90);
            assert(fabsf(g.pitch)<.001f && fabsf(g.roll)<.001f && fabsf(g.yaw-side*90)<.001f);
        }
    }
    puts("hold / yaw / per-wheel drive checks passed");
}
