#include "roll_compensator.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>

int main(void)
{
    roll_comp_output_t o;
    for (int sign = -1; sign <= 1; sign += 2) {
        roll_comp_init();
        roll_comp_set_enable(true);
        for (int i = 0; i < 400; ++i) {
            roll_comp_calculate(.01f, sign * 8.f, &o);
            assert(o.left_comp == -o.right_comp && fabsf(o.raw_out) <= 6.f);
            if (i < 55) assert(o.raw_out == 0);
        }
        assert(sign * o.right_comp > 0);
        for (int i = 0; i < 100; ++i) roll_comp_calculate(.01f, NAN, &o);
        assert(o.raw_out == 0);
        for (int i = 0; i < 150; ++i) roll_comp_calculate(.01f, sign * 1.4f, &o);
        assert(o.raw_out == 0);
        for (int i = 0; i < 150; ++i) roll_comp_calculate(.01f, sign * 7.f, &o);
        assert(sign * o.right_comp > 0);
        roll_comp_set_enable(false);
        for (int i = 0; i < 100; ++i) roll_comp_calculate(.01f, sign * 7.f, &o);
        assert(o.raw_out == 0);
    }
    puts("roll OK");
}
