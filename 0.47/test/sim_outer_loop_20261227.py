#!/usr/bin/env python3
"""0.47 位置外环的降阶离线仿真（假设级，不是固件，不是实车结论）。

用途：在不动实车参数的前提下，比较 0.47 现行外环 (lqr_pos_lean + lqr_pos_integral,
默认增益) 与几组候选参数在"左轮编码器读数恒 0"这一实测条件下的闭环倾向。

模型（全部为假设，参数未辨识）：
  - 内环/车体：a = G * lean_actual，lean_actual 为一阶滞后跟踪 pos_out，G = g (cm/s^2/°)
  - 静摩擦：|a_cmd| <= af 时 a = 0，否则 a = sign*(|a_cmd| - af)
  - 里程计：位置 = 0.5 * 真位移（两轮脉冲取平均，左轮恒 0）
            速度 = 最近 6 个控制周期 delta_cm / 0.06（odom.c ODOM_TICK_S=0.01）
  外环函数逐行对应 main_car/user/pid/lqr.c 与 pid.c。

用法：python3 sim_outer_loop_20261227.py [--sweep]
"""
import math
import sys

DT = 0.01257          # 实测 trace 平均周期 12.57 ms (79.6 Hz)
G = 9.81 * 100.0 * math.pi / 180.0   # 17.12 cm/s^2 per degree

DEFAULT = dict(ki=0.5625, vel_lo=2.0, vel_hi=5.0, amax=8.0, lean_max=8.0,
               kx=5.0, kv=2.25, kp=18.0)


def soft_deadband(err, db, sb):
    a = abs(err)
    if a <= db:
        return 0.0
    if sb > 0.0 and a < db + sb:
        t = (a - db) / sb
        eff = sb * t * t
    else:
        eff = a - db
    return eff if err > 0 else -eff


def vel_gain(v, lo, hi):
    a = abs(v)
    if a <= lo:
        return 0.0
    if a >= hi:
        return 1.0
    t = (a - lo) / (hi - lo)
    return t * t * (3.0 - 2.0 * t)


def desired_return_speed(e, p, amax, vmax=30.0):
    if p <= 1e-6:
        return 0.0
    v = p * abs(e)
    lin = amax / (p * p)
    if abs(e) > lin:
        v = math.sqrt(max(0.0, 2.0 * amax * (abs(e) - 0.5 * lin)))
    v = min(v, vmax)
    return v if e >= 0 else -v


def lqr_pos_lean(err, v, c):
    v_eff = v * vel_gain(v, c['vel_lo'], c['vel_hi'])
    e = soft_deadband(err, 0.267, 0.533)
    raw = c['kv'] * (desired_return_speed(e, c['kx'] / c['kv'], c['amax']) - v_eff) / c['kp']
    return c['lean_max'] * math.tanh(raw / c['lean_max'])


class Integral:
    def __init__(self, c):
        self.c = c
        self.i = 0.0

    def update(self, dt, err, v):
        c = self.c
        ea = abs(err)
        acc = (ea > 0.267 and ea < 6.0 and abs(v) < 4.0 and (self.i * err) >= 0.0)
        if acc:
            self.i += c['ki'] * err * dt
            self.i = min(5.0, max(-5.0, self.i))
        else:
            near = (ea < 6.0 and abs(v) < 4.0)
            self.i *= math.exp(-dt / (0.5 if near else 0.3))
        return self.i


def run(c, tau_inner=0.10, af=12.0, viscous=0.0, t_total=40.0, x0=0.0, v0=0.6,
        left_encoder_zero=True, delay=0.0):
    """返回指标 dict。left_encoder_zero=False 时两轮都计（用于对照）。"""
    x, v = x0, v0
    pitch = 0.0
    integ = Integral(c)
    win = [0.0] * 6
    idx = 0
    dq_len = max(1, int(round(delay / DT)))
    dq = [0.0] * dq_len
    pos_scale = 0.5 if left_encoder_zero else 1.0
    vel_scale = 0.5 if left_encoder_zero else 1.0

    n = int(t_total / DT)
    meas_pos_hist = []
    lean_hist = []
    int_hist = []
    v_true_hist = []
    for k in range(n):
        meas_pos = pos_scale * x
        # odom: 每周期 delta_cm = 脉冲 * cm_per_pulse；这里直接用位移增量
        delta_cm = vel_scale * v * DT
        win[idx] = delta_cm
        idx = (idx + 1) % 6
        meas_vel = sum(win) / 0.06
        err = 0.0 - meas_pos
        prop = lqr_pos_lean(err, meas_vel, c)
        ii = integ.update(DT, err, meas_vel)
        lean = prop + ii
        lean = min(c['lean_max'], max(-c['lean_max'], lean))
        # 内环：目标俯仰 = -lean，实际俯仰一阶跟踪；加速度 = -G * pitch
        tgt = -lean
        pitch += (tgt - pitch) * DT / max(tau_inner, 1e-4)
        a_cmd = -G * pitch
        # 可选纯延迟（作用在加速度命令上，模拟传输/采样延迟）
        if dq_len > 1:
            a_del = dq[0]
            dq = dq[1:] + [a_cmd]
        else:
            a_del = a_cmd
        if abs(a_del) <= af:
            a = 0.0
        else:
            a = (abs(a_del) - af) * (1.0 if a_del > 0 else -1.0)
        a -= viscous * v
        v += a * DT
        x += v * DT
        meas_pos_hist.append(meas_pos)
        lean_hist.append(lean)
        int_hist.append(ii)
        v_true_hist.append(v)

    half = n // 2
    def rms(xs):
        return math.sqrt(sum(q * q for q in xs) / max(1, len(xs)))
    rev = sum(1 for j in range(half + 1, n) if (v_true_hist[j] - 0) * (v_true_hist[j - 1] - 0) < 0)
    # settle：最后 5s 内 |meas_pos| 最大值
    tail = meas_pos_hist[-int(5.0 / DT):]
    return dict(
        max_pos=max(abs(q) for q in meas_pos_hist),
        rms_pos_2nd=rms(meas_pos_hist[half:]),
        tail_max= max(abs(q) for q in tail),
        max_lean=max(abs(q) for q in lean_hist),
        peak_int=max(abs(q) for q in int_hist),
        zero_cross_2nd=rev,
        final_pos=meas_pos_hist[-1],
    )


CONFIGS = [
    ('baseline (0.47 current)', dict(DEFAULT)),
    ('A ki=0', dict(DEFAULT, ki=0.0)),
    ('B ki=0, vel_lo=0.5, hi=2.0', dict(DEFAULT, ki=0.0, vel_lo=0.5, vel_hi=2.0)),
    ('C ki=0.15', dict(DEFAULT, ki=0.15)),
    ('D ki=0, vel 0.5/2, lean_max=5', dict(DEFAULT, ki=0.0, vel_lo=0.5, vel_hi=2.0, lean_max=5.0)),
]


def fmt(name, r):
    return (f"{name:32s} max|pos|={r['max_pos']:6.2f}cm rms2={r['rms_pos_2nd']:5.2f} "
            f"tail5s={r['tail_max']:5.2f} max|lean|={r['max_lean']:4.2f}° "
            f"peak|I|={r['peak_int']:4.2f}° zc2={r['zero_cross_2nd']:2d} end={r['final_pos']:+6.2f}")


def main():
    sweep = '--sweep' in sys.argv
    print(f"dt={DT*1000:.2f}ms G={G:.2f} cm/s^2/°  (降阶假设模型，非实车)")
    if not sweep:
        for tau, af in [(0.08, 10.0), (0.10, 12.0), (0.14, 18.0)]:
            print(f"\n-- tau_inner={tau}s af={af} cm/s^2, 左轮读数=0 --")
            for name, c in CONFIGS:
                print(fmt(name, run(c, tau_inner=tau, af=af)))
        print("\n-- 对照：两轮都正常 (left_encoder_zero=False), tau=0.10 af=12 --")
        for name, c in CONFIGS[:2]:
            print(fmt(name, run(c, tau_inner=0.10, af=12.0, left_encoder_zero=False)))
        print("\n-- 对照：纯延迟 delay=0.06s, tau=0.10 af=12, 左轮=0 --")
        for name, c in CONFIGS[:4]:
            print(fmt(name, run(c, tau_inner=0.10, af=12.0, delay=0.06)))
        return
    # sweep: 统计每配置在 tau×af 网格上"尾 5s 最大偏差 <= 1.5cm"的格子数
    taus = [0.06, 0.08, 0.10, 0.12, 0.14]
    afs = [6.0, 9.0, 12.0, 15.0, 18.0]
    print(f"{'config':34s} calm_cells/25  mean_rms2  mean_max_pos")
    for name, c in CONFIGS:
        rs = [run(c, tau_inner=t, af=a) for t in taus for a in afs]
        calm = sum(1 for r in rs if r['tail_max'] <= 1.5)
        print(f"{name:34s} {calm:2d}/25          {sum(r['rms_pos_2nd'] for r in rs)/len(rs):6.2f}     {sum(r['max_pos'] for r in rs)/len(rs):6.2f}")


if __name__ == '__main__':
    main()
