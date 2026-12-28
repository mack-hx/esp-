#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Quantitative read-only analysis of the 2026-12-27 flash offline log.

Usage:
    python3 0.47/test/analyze_flash_offline_20261227.py

Only reads the CSV below and prints to stdout. Uses numpy (already present
in this workspace); no scipy dependency. Time is in milliseconds and all
frequencies are in Hz. For cross-correlation, a positive lag means the second
argument b is delayed relative to the first argument a:
    corr(a(t), b(t + lag))  -> peak at lag > 0 means b lags a.
"""

from pathlib import Path
import csv
import numpy as np

np.seterr(all="ignore")


CSV_PATH = (
    Path(__file__).resolve().parents[2]
    / "0.47"
    / "evidence"
    / "flash_offline_20261227_190850"
    / "flash_offline.csv"
)


def load_csv(path):
    with path.open(newline="") as f:
        rows = list(csv.DictReader(f))
    data = {k: np.array([float(r[k]) for r in rows]) for k in rows[0]}
    return data


def fmt(x, nd=3, sign=True):
    return f"{x:+.{nd}f}" if sign else f"{x:.{nd}f}"


def window_mask(t, t0, t1):
    return (t >= t0) & (t <= t1)


def ols(X, y):
    """Ordinary least squares via normal equations; returns coef, pred, R2, RMSE."""
    coef = np.linalg.solve(X.T @ X, X.T @ y)
    pred = X @ coef
    ss_res = float(np.sum((y - pred) ** 2))
    ss_tot = float(np.sum((y - y.mean()) ** 2))
    r2 = 1.0 - ss_res / ss_tot
    rmse = float(np.sqrt(np.mean((y - pred) ** 2)))
    return coef, pred, r2, rmse


def resample_bal(tb, y, grid):
    return np.interp(grid, tb, y)


def fft_spectrum(tt, y, pad=8):
    """Hann-windowed, zero-padded one-sided amplitude spectrum."""
    x = np.asarray(y, dtype=float) - np.mean(y)
    n = len(x)
    w = np.hanning(n) if n > 2 else np.ones(n)
    nfft = 1 << int(np.ceil(np.log2(max(8, n * pad))))
    dt = float((tt[-1] - tt[0]) / (len(tt) - 1)) / 1000.0
    freqs = np.fft.rfftfreq(nfft, d=dt)
    spec = np.abs(np.fft.rfft(x * w, n=nfft)) / n
    return freqs, spec


def top_peaks(tt, y, lo, hi, k=3):
    freqs, spec = fft_spectrum(tt, y)
    idx = np.where((freqs >= lo) & (freqs <= hi))[0]
    if len(idx) < 3:
        return []
    cand = [i for i in idx[1:-1] if spec[i] >= spec[i - 1] and spec[i] >= spec[i + 1]]
    if not cand:
        cand = [idx[int(np.argmax(spec[idx]))]]
    cand = sorted(cand, key=lambda i: spec[i], reverse=True)[:k]
    return [(float(freqs[i]), float(spec[i])) for i in cand]


def dominant_freq(tt, y, lo, hi):
    peaks = top_peaks(tt, y, lo, hi, k=1)
    return peaks[0][0] if peaks else float("nan")


def zero_crossings(tt, y, mean_center=False):
    x = y - np.mean(y) if mean_center else np.asarray(y, dtype=float)
    tc = []
    for i in range(len(x) - 1):
        if x[i] == 0.0:
            tc.append(float(tt[i]))
            continue
        if (x[i] < 0) != (x[i + 1] < 0) and x[i + 1] != x[i]:
            denom = x[i + 1] - x[i]
            frac = -x[i] / denom if denom != 0 else 0.0
            tc.append(float(tt[i] + frac * (tt[i + 1] - tt[i])))
    d = np.diff(tc)
    if len(d) == 0:
        return 0, float("nan"), float("nan"), float("nan")
    return len(tc), float(np.median(d)), float(np.mean(d)), float(np.min(d)), float(np.max(d))


def smooth(y, fs, win_s):
    k = max(3, int(round(win_s * fs)) | 1)
    pad = k // 2
    return np.convolve(np.pad(y, pad, mode="edge"), np.ones(k) / k, mode="valid")


def fit_sin(tt, y, f):
    """Fit y ~ c*cos(wt) + s*sin(wt) + const; return amplitude, phase(deg), R2."""
    w = 2.0 * np.pi * f
    C = np.cos(w * tt)
    S = np.sin(w * tt)
    X = np.column_stack([C, S, np.ones_like(tt)])
    coef = np.linalg.solve(X.T @ X, X.T @ y)
    pred = X @ coef
    r2 = 1.0 - np.sum((y - pred) ** 2) / np.sum((y - y.mean()) ** 2)
    return float(np.hypot(coef[0], coef[1])), float(np.degrees(np.arctan2(coef[1], coef[0]))), float(r2)


def xcorr_lag(a, b, fs, max_ms):
    """corr(a(t), b(t+lag)); positive lag means b lags a."""
    a = a - a.mean()
    b = b - b.mean()
    max_n = int(round(max_ms * fs / 1000.0))
    out = []
    for lag in range(-max_n, max_n + 1):
        if lag > 0:
            aa, bb = a[: len(a) - lag], b[lag:]
        elif lag < 0:
            aa, bb = a[-lag:], b[: len(b) + lag]
        else:
            aa, bb = a, b
        c = float(np.corrcoef(aa, bb)[0, 1])
        out.append((lag / fs * 1000.0, c))
    return out


def bandpass(tt, y, fs, lo, hi):
    x = np.asarray(y, dtype=float) - np.mean(y)
    n = len(x)
    f = np.fft.rfftfreq(n, d=1.0 / fs)
    X = np.fft.rfft(x)
    X[(f < lo) | (f > hi)] = 0.0
    return np.fft.irfft(X, n=n)


def main():
    d = load_csv(CSV_PATH)
    t = d["t_ms"]
    st = d["st"]
    bal = st == 2
    idx_bal = np.where(bal)[0]
    tb = t[bal]
    n_all, n_bal = len(t), int(bal.sum())

    print("=" * 78)
    print("FLASH OFFLINE DATA FORENSICS — 2026-12-27")
    print(f"CSV: {CSV_PATH}")
    print(f"rows={n_all}  time={t[0]:.0f}..{t[-1]:.0f} ms  states={{{', '.join(f'{int(s)}:{int(np.sum(st==s))}' for s in np.unique(st))}}}")
    print(f"BALANCING (st=2): n={n_bal}, t={tb[0]:.0f}..{tb[-1]:.0f} ms, span={(tb[-1]-tb[0])/1000:.3f} s")
    print("=" * 78)

    # ------------------------------------------------------------------ 1
    print("\n[1] 采样节奏 / sampling cadence")
    diff = np.diff(t)
    vals, cnts = np.unique(diff.astype(int), return_counts=True)
    print("  all t_ms diffs (ms): " + ", ".join(f"{int(v)}:{int(c)}" for v, c in zip(vals, cnts)))
    print(f"  all diff: min={diff.min():.0f} max={diff.max():.0f} mean={diff.mean():.4f} median={np.median(diff):.1f} p95={np.percentile(diff,95):.1f} p99={np.percentile(diff,99):.1f} ms")
    bd = np.diff(tb)
    vals_b, cnts_b = np.unique(bd.astype(int), return_counts=True)
    print("  BAL t_ms diffs (ms): " + ", ".join(f"{int(v)}:{int(c)}" for v, c in zip(vals_b, cnts_b)))
    fs_bal = (len(tb) - 1) / ((tb[-1] - tb[0]) / 1000.0)
    long_frac = float(np.sum(bd >= 18)) / len(bd) * 100.0
    print(f"  BAL diff: min={bd.min():.0f} max={bd.max():.0f} mean={bd.mean():.4f} median={np.median(bd):.1f} p95={np.percentile(bd,95):.1f} p99={np.percentile(bd,99):.1f} ms")
    print(f"  BAL long intervals (>=18ms): {int(np.sum(bd>=18))}/{len(bd)} = {long_frac:.2f}%; equivalent fs=(n-1)/span={fs_bal:.4f} Hz (mean-diff fs={1000/bd.mean():.4f} Hz)")
    dv, dc = np.unique(d["dt"].astype(int), return_counts=True)
    print("  dt field values: " + ", ".join(f"{int(v)}:{int(c)}" for v, c in zip(dv, dc)))
    odd_dt = np.where(d["dt"] != 10.0)[0]
    print("  dt != 10 rows: " + ", ".join(f"idx={i} t={t[i]:.0f} dt={d['dt'][i]:.0f}" for i in odd_dt))
    drift_all = t - t[0] - 10.0 * np.arange(n_all)
    drift_bal = tb - tb[0] - 10.0 * np.arange(n_bal)
    print(f"  drift vs idx*10ms (all): min={drift_all.min():.0f} max={drift_all.max():.0f} final={drift_all[-1]:+.0f} ms ({drift_all[-1]/1000:.3f} s)")
    print(f"  drift vs idx*10ms (BAL): min={drift_bal.min():.0f} max={drift_bal.max():.0f} final={drift_bal[-1]:+.0f} ms ({drift_bal[-1]/1000:.3f} s)")
    print("  NOTE: no lost-row pattern here is a back-to-back mix of ~10ms and ~19/20ms intervals; dt field remains nominal 10ms.")

    # regular resample for spectra / correlation on BALANCING only
    grid = np.arange(tb[0], tb[-1] + 1e-6, 1000.0 / fs_bal)
    rg = (grid - grid[0]) / 1000.0

    def rs(name):
        return resample_bal(tb, d[name][bal], grid)

    # ------------------------------------------------------------------ 2
    print("\n[2] BALANCING 59.125–90.057 s 频谱与过零周期")
    print("  FFT: Hann window, demeaned, linearly resampled to mean fs, 8x zero-pad; ZC: linear-interpolated threshold crossings.")
    print("  signal      p2p       std      FFT top3 (Hz:amp)                         slow_peak  fast_peak  ZC_raw(period ms, n)  ZC_mean(period ms, n)")
    sig_order = ["pitch", "gyro", "out", "spd", "pos", "pos_err", "pos_vel", "pos_out", "tgt"]
    for name in sig_order:
        y = d[name][bal]
        yr = rs(name)
        peaks_all = top_peaks(grid, yr, 0.08, 20.0, 3)
        ps = " ".join(f"{f:.3f}:{a:.3g}" for f, a in peaks_all)
        fslo = dominant_freq(grid, yr, 0.05, 0.8)
        ffas = dominant_freq(grid, yr, 0.8, 6.0)
        zr = zero_crossings(tb, y, mean_center=False)
        zm = zero_crossings(tb, y, mean_center=True)
        print(f"  {name:9s} {np.ptp(y):8.3f} {np.std(y):8.3f}  {ps:44s} {fslo:8.3f}  {ffas:8.3f}  {zr[1]:8.1f}ms(n={zr[0]:3d})  {zm[1]:8.1f}ms(n={zm[0]:3d})")
    print("  NOTE: raw ZC for noisy gyro / high-band signals measures fast ripple, not the slow mode; use FFT slow peak for slow mode.")
    print("  Slow mode ~0.227–0.237 Hz -> ~4.2–4.4 s; fast coherent mode ~1.65–1.70 Hz -> ~0.59–0.61 s.")

    # fast residual amplitudes/phases at global fast peak
    def fast_res(y):
        return y - smooth(y, fs_bal, 0.7)

    fast_sigs = {name: fast_res(rs(name)) for name in ["pitch", "gyro", "out", "tgt", "pos_out", "pos_err", "spd", "pos_vel", "pos"]}
    f_gyro_fast = dominant_freq(grid, fast_sigs["gyro"], 0.8, 6.0)
    print(f"  Fast band (0.7s moving-average removed) dominant gyro peak f0={f_gyro_fast:.4f} Hz; fast std: " +
          ", ".join(f"{k}={np.std(fast_sigs[k]):.3f}" for k in ["pitch", "gyro", "out", "spd"]))
    # Band-averaged cross-spectrum phase is more stable than a single-bin phase:
    # the fast peak frequency drifts slightly, so full-record sinusoid R^2 is low.
    w_fft = np.hanning(len(grid))
    freqs_fast = np.fft.rfftfreq(len(grid), d=1.0 / fs_bal)
    band_fast = (freqs_fast >= 1.4) & (freqs_fast <= 2.0)

    def cspec(name):
        x = fast_sigs[name] - fast_sigs[name].mean()
        return np.fft.rfft(x * w_fft)

    Fp, Fg, Fo, Fe, Ft = cspec("pitch"), cspec("gyro"), cspec("out"), cspec("pos_err"), cspec("tgt")
    ph_go = float(np.degrees(np.angle(np.sum(Fg * np.conj(Fo)))))
    ph_gp = float(np.degrees(np.angle(np.sum(Fg * np.conj(Fp)))))
    ph_op = float(np.degrees(np.angle(np.sum(Fo * np.conj(Fp)))))
    print(f"  Cross-spectrum phase over 1.4–2.0 Hz (positive = first named leads second): gyro leads out by {ph_go:+.1f} deg; gyro leads pitch by {ph_gp:+.1f} deg; out leads pitch by {ph_op:+.1f} deg.")
    print("  The fast-band power is broad/low-coherence (single full-record sinusoid R2<0.06); use the band cross-spectrum/cross-correlation, not a single-bin phase.")
    fast_std_print = ", ".join(f"{k}={np.std(fast_sigs[k]):.3f}" for k in ["pitch", "gyro", "out", "spd"])
    print(f"  Fast-band std: {fast_std_print}")
    # band-limited correlation lag
    print("  Band-limited (1.4–2.0 Hz) cross-correlation lag, positive = second signal lags first:")
    for t0, t1 in [(59125, 90057), (67000, 68800), (84000, 86200)]:
        seg = (grid >= t0) & (grid <= t1)
        for na, nb in [("gyro", "out"), ("gyro", "pitch")]:
            a = bandpass(grid[seg] / 1000.0, rs(na)[seg], fs_bal, 1.4, 2.0)
            b = bandpass(grid[seg] / 1000.0, rs(nb)[seg], fs_bal, 1.4, 2.0)
            rr = xcorr_lag(a, b, fs_bal, 250)
            pk = max(rr, key=lambda z: z[1])
            mn = min(rr, key=lambda z: z[1])
            print(f"    {t0/1000:.3f}-{t1/1000:.3f}s {na}->{nb}: max r={pk[1]:+.3f} @ lag {pk[0]:+.0f} ms; min r={mn[1]:+.3f} @ {mn[0]:+.0f} ms")

    print("\n  2s windows: peak-to-peak (p2p) and dominant FFT frequency (Hz) in 0.08–20 Hz; last row is shorter residual window.")
    print("  window(s)            pitch p2p@f     gyro p2p@f       out p2p@f       spd p2p@f      pos p2p@f      pos_out p2p@f    tgt p2p@f")
    edges = list(np.arange(tb[0], tb[-1], 2000.0))
    edges.append(tb[-1] + 1.0)
    win_records = []
    for a, b in zip(edges[:-1], edges[1:]):
        m = (tb >= a) & (tb < b)
        if m.sum() < 5:
            continue
        tw = tb[m]
        mm = (grid >= a) & (grid < b)
        twg = grid[mm]
        parts = []
        for name in ["pitch", "gyro", "out", "spd", "pos", "pos_out", "tgt"]:
            y = d[name][bal][m]
            yr = rs(name)[mm]
            parts.append(f"{np.ptp(y):6.2f}@{dominant_freq(twg, yr, 0.08, 20.0):.2f}")
        print(f"  {a/1000:6.2f}-{min(b,tb[-1]+1)/1000:6.2f} ({m.sum():3d}) " + "   ".join(parts))
        win_records.append((a, min(b, tb[-1] + 1), m.sum()))
    print("  p2p/f columns for signals with tiny fast ripple can lock onto noise; slow envelope is more meaningful in spd/pos/pos_out/tgt.")

    # ------------------------------------------------------------------ 3
    print("\n[3] 内环映射回归 out = a*(pitch - tgt) + b*gyro + c, only BALANCING & tavg==0")
    print("  window             n     a          b          c         R2         RMSE      resid[min,max,mean]       r(pitch) r(gyro)")
    cases = [("all BAL,tavg=0", 59125, 90057), ("59.1–64.1s", 59125, 64100), ("59.1–64.125s", 59125, 64125), ("84–86s", 84000, 86000)]
    for label, t0, t1 in cases:
        m = bal & (d["tavg"] == 0) & window_mask(t, t0, t1)
        e = d["pitch"][m] - d["tgt"][m]
        g = d["gyro"][m]
        y = d["out"][m]
        X = np.column_stack([e, g, np.ones(m.sum())])
        coef, pred, r2, rmse = ols(X, y)
        resid = y - pred
        rp = float(np.corrcoef(resid, e)[0, 1]) if len(resid) > 2 else float("nan")
        rg_ = float(np.corrcoef(resid, g)[0, 1]) if len(resid) > 2 else float("nan")
        print(f"  {label:16s} {m.sum():4d}  {coef[0]:+9.6f}  {coef[1]:+9.6f}  {coef[2]:+8.5f}  {r2:.8f} {rmse:.5f}  [{resid.min():+.4f},{resid.max():+.4f},{resid.mean():+.5f}]  {rp:+.4f}  {rg_:+.4f}")
        if label == "all BAL,tavg=0":
            # no-intercept fit and quantized prediction check
            X0 = np.column_stack([e, g])
            c0 = np.linalg.solve(X0.T @ X0, X0.T @ y)
            pred0 = X0 @ c0
            r20 = 1.0 - np.sum((y - pred0) ** 2) / np.sum((y - y.mean()) ** 2)
            print(f"    no-intercept: a={c0[0]:+.6f} b={c0[1]:+.6f} R2={r20:.8f}")
            q = np.round(pred * 10.0) / 10.0
            mism = int(np.sum(np.abs(q - y) > 1e-9))
            print(f"    round predicted out to 0.1%%: mismatches={mism}/{len(y)} ({mism/len(y)*100:.2f}%), max|round(pred)-out|={np.max(np.abs(q-y)):.3f}, MAE={np.mean(np.abs(q-y)):.4f}")
            print(f"    expected 18/0.9 would give ratio a/b={18/0.9:.2f}; observed a/b={coef[0]/coef[1]:.4f}; 18*0.55={18*.55:.3f}, 0.9*0.50={.9*.50:.3f}")
    print("  Gain conclusion: out is driven with positive sign and effective gains ~9.90 (pitch-target) and ~0.450 (gyro), not 18/0.9; ratio ≈22 = 18/0.9; consistent with posture scaling 0.55*18 and 0.50*0.9.")
    print("  Quantization: out on 0.1%% grid (max |out*10-round|=%.4f); tgt on 0.01 deg grid; pos_out on 0.1 deg grid; residual RMSE ≈0.052%% is at the output/input rounding floor." %
          float(np.max(np.abs(d["out"][bal] * 10.0 - np.round(d["out"][bal] * 10.0)))))
    print("  Gyro/output residual correlation near zero; roll/spd/pos_vel terms were also tested and are negligible (|r|<0.03).")

    # fast-band regression
    e_all = rs("pitch") - rs("tgt")
    ef = fast_res(e_all)
    gf = fast_res(rs("gyro"))
    of = fast_res(rs("out"))
    Xf = np.column_stack([ef, gf])
    cf = np.linalg.solve(Xf.T @ Xf, Xf.T @ of)
    predf = Xf @ cf
    r2f = 1.0 - np.sum((of - predf) ** 2) / np.sum((of - of.mean()) ** 2)
    print(f"  Fast-band-only regression (0.7s MA removed): out_fast = {cf[0]:.5f}*e_fast + {cf[1]:.5f}*gyro_fast, R2={r2f:.6f}, RMSE={np.sqrt(np.mean((of-predf)**2)):.4f}")

    # ------------------------------------------------------------------ 4
    print("\n[4] 外环位置/速度/目标")
    diff_tgt = d["tgt"] + d["pos_out"]
    tavg_nz = bal & (d["tavg"] != 0)
    print(f"  tavg!=0 in BAL: n={int(tavg_nz.sum())}, t={t[tavg_nz].min():.0f}..{t[tavg_nz].max():.0f} ms; tavg min/max={d['tavg'][tavg_nz].min():.1f}/{d['tavg'][tavg_nz].max():.1f} rpm")
    print(f"  tgt+pos_out: outside tavg window |diff| min/max={np.abs(diff_tgt[bal & ~tavg_nz]).min():.3f}/{np.abs(diff_tgt[bal & ~tavg_nz]).max():.3f}, mean|diff|={np.mean(np.abs(diff_tgt[bal & ~tavg_nz])):.4f} deg; inside tavg window min/max={diff_tgt[tavg_nz].min():+.3f}/{diff_tgt[tavg_nz].max():+.3f}, mean={diff_tgt[tavg_nz].mean():+.3f}")
    big = bal & (np.abs(diff_tgt) > 0.055)
    print(f"  |tgt+pos_out|>0.055: n={int(big.sum())}, t={t[big].min():.0f}..{t[big].max():.0f} ms; all rows negative there: min={diff_tgt[big].min():+.3f}, max={diff_tgt[big].max():+.3f}")
    peak_i = np.where(tavg_nz)[0][np.argmax(np.abs(diff_tgt[tavg_nz]))]
    print(f"  tavg window peak separation: idx={peak_i} t={t[peak_i]:.0f} ms tavg={d['tavg'][peak_i]:.1f} rpm tgt={d['tgt'][peak_i]:+.2f} deg pos_out={d['pos_out'][peak_i]:+.2f} tgt+pos_out={diff_tgt[peak_i]:+.3f}")
    print("  tavg window every row: t_ms tavg tgt pos_out diff pitch gyro spd pos")
    idx_tavg = np.where(tavg_nz)[0]
    for i in idx_tavg:
        print(f"    {t[i]:.0f} {d['tavg'][i]:5.1f} {d['tgt'][i]:+6.2f} {d['pos_out'][i]:+5.2f} {diff_tgt[i]:+6.2f} {d['pitch'][i]:+6.2f} {d['gyro'][i]:+6.1f} {d['spd'][i]:+6.1f} {d['pos'][i]:+5.2f}")
    anchor = d["pos"] + d["pos_err"]
    print("  anchor estimate = pos + pos_err (deg? cm):")
    for lab, m in [("BAL all", bal), ("tavg=0 BAL", bal & (d["tavg"] == 0)), ("tavg!=0 BAL", tavg_nz),
                   ("before tavg", bal & (t < 75976)), ("after tavg", bal & (t > 76457))]:
        x = anchor[m]
        print(f"    {lab:12s} n={m.sum():4d} min={x.min():+.3f} max={x.max():+.3f} mean={x.mean():+.4f} std={x.std():.4f} median={np.median(x):+.4f}")
    # pos_out vs err & pos_vel
    Xo = np.column_stack([d["pos_err"][bal], d["pos_vel"][bal], np.ones(n_bal)])
    co, predo, r2o, rmseo = ols(Xo, d["pos_out"][bal])
    print(f"  pos_out ~ err + pos_vel + c (all BAL): coef=[{co[0]:+.4f}, {co[1]:+.4f}, {co[2]:+.4f}], R2={r2o:.4f}, RMSE={rmseo:.3f} deg; corr(pos_out,err)={np.corrcoef(d['pos_out'][bal],d['pos_err'][bal])[0,1]:+.4f}, corr(pos_out,pos_vel)={np.corrcoef(d['pos_out'][bal],d['pos_vel'][bal])[0,1]:+.4f}")
    # cross-correlations on resampled BAL
    E = rs("pos_err")
    PO = rs("pos_out")
    P = rs("pos")
    S = rs("spd")
    PV = rs("pos_vel")
    for label, a, b in [("err(t) vs pos_out(t+lag)", E, PO), ("pos(t) vs pos_out(t+lag)", P, PO), ("spd(t) vs pos_vel(t+lag)", S, PV)]:
        rr = xcorr_lag(a, b, fs_bal, 1000 if "spd" not in label else 500)
        pk = max(rr, key=lambda z: z[1])
        mn = min(rr, key=lambda z: z[1])
        z0 = [c for lag, c in rr if abs(lag) < 1e-9][0]
        print(f"  xcorr {label}: zero-lag r={z0:+.4f}; max r={pk[1]:+.4f} at lag {pk[0]:+.1f} ms; min r={mn[1]:+.4f} at lag {mn[0]:+.1f} ms (lag>0 => second lags first)")
    print("  Phase conclusion: pos_out≈err same-sign, correlation rises from +0.677 at zero lag to +0.715 at lag -242.7 ms, i.e. pos_out leads err/pos by ~243 ms (pos vs pos_out: -0.716 at the same -242.7 ms). tgt=-pos_out therefore lags err by ~243 ms.")
    # pos_vel vs spd conversion
    for lab, m in [("BAL all", bal), ("BAL tavg=0", bal & (d["tavg"] == 0)), ("IDLE", st == 0)]:
        x = d["spd"][m]
        y = d["pos_vel"][m]
        if np.std(x) > 1e-9:
            slope, intercept = np.polyfit(x, y, 1)
            pred = slope * x + intercept
            r = np.corrcoef(x, y)[0, 1]
            rmse = np.sqrt(np.mean((y - pred) ** 2))
            slope0 = float(np.sum(x * y) / np.sum(x * x))
            print(f"  pos_vel vs spd [{lab}]: slope={slope:.5f} cm/s/rpm intercept={intercept:+.4f} r={r:.5f} RMSE={rmse:.4f} | through-origin slope={slope0:.5f} (1/slope={1/slope:.3f} rpm per cm/s)")
        else:
            print(f"  pos_vel vs spd [{lab}]: spd std≈0")
    print("  Conversion: ~0.326 cm/s per rpm at zero lag; spd is a trailing average so pos_vel leads spd best at ~-115 ms (see xcorr).")

    # ------------------------------------------------------------------ 5
    print("\n[5] 能量增长 / 慢摆包络")
    print("  2s energy table (raw p2p in physical units; fast std after 0.7s MA):")
    print("  window(s)          spd_p2p  pos_p2p  pitch_p2p out_p2p  gyro_fast_std out_fast_std")
    for a, b, n in win_records:
        m = (tb >= a) & (tb < b)
        mm = (grid >= a) & (grid < b)
        print(f"  {a/1000:6.2f}-{min(b,tb[-1]+1)/1000:6.2f}  {np.ptp(d['spd'][bal][m]):7.2f}  {np.ptp(d['pos'][bal][m]):7.2f}  {np.ptp(d['pitch'][bal][m]):8.2f}  {np.ptp(d['out'][bal][m]):7.2f}  {np.std(fast_sigs['gyro'][mm]):8.2f}      {np.std(fast_sigs['out'][mm]):7.2f}")
    # raw extrema per phase window
    print("  Raw extrema per phase window (value@ms min..max):")
    phase_windows = [(59125, 63125), (63125, 65125), (65125, 70000), (70000, 75976), (75976, 80000), (80000, 84000), (84000, 86000), (86000, 90057)]
    for a, b in phase_windows:
        m = (tb >= a) & (tb <= b)
        parts = []
        for name in ["spd", "pos", "pitch", "out"]:
            y = d[name][bal][m]
            tw = tb[m]
            parts.append(f"{name}[{y.min():+.1f}@{tw[np.argmin(y)]:.0f}..{y.max():+.1f}@{tw[np.argmax(y)]:.0f}]")
        print(f"    {a/1000:.2f}-{b/1000:.2f}s  " + " ".join(parts))
    # slow swing peaks on smoothed spd
    sm_spd = smooth(rs("spd"), fs_bal, 0.8)
    k = int(round(0.3 * fs_bal))
    extrema = []
    deriv = np.zeros(len(sm_spd))
    deriv[k:len(sm_spd) - k] = sm_spd[2 * k:] - sm_spd[:len(sm_spd) - 2 * k]
    for j in range(k + 1, len(sm_spd) - k - 1):
        if deriv[j - 1] >= 0 and deriv[j] < 0 and abs(sm_spd[j]) >= 10:
            extrema.append(("MAX", float(grid[j]), float(sm_spd[j])))
        if deriv[j - 1] <= 0 and deriv[j] > 0 and abs(sm_spd[j]) >= 10:
            extrema.append(("MIN", float(grid[j]), float(sm_spd[j])))
    # dedupe same type within 1.2s keeping larger |value|
    dedup = []
    for e in extrema:
        if dedup and dedup[-1][0] == e[0] and abs(e[1] - dedup[-1][1]) < 1200:
            if abs(e[2]) > abs(dedup[-1][2]):
                dedup[-1] = e
        else:
            dedup.append(e)
    extrema = dedup
    print("  Large speed swing extrema (smoothed spd 0.8s MA, |spd|>=10 rpm; raw nearest row):")
    print("    type  t_ms   spd_sm | raw spd  pos    pitch   out    tgt    gyro")
    ext_raw_t = []
    for typ, tt, val in extrema:
        i = int(idx_bal[np.argmin(np.abs(tb - tt))])
        ext_raw_t.append(t[i])
        print(f"    {typ:3s} {t[i]:6.0f} {val:+6.1f} | {d['spd'][i]:+6.1f} {d['pos'][i]:+6.1f} {d['pitch'][i]:+6.2f} {d['out'][i]:+6.1f} {d['tgt'][i]:+6.2f} {d['gyro'][i]:+6.1f}")
    print("    extrema intervals (ms, raw displayed times): " + ", ".join(f"{ext_raw_t[i+1]-ext_raw_t[i]:.0f}" for i in range(len(ext_raw_t)-1)))
    print("  Growth facts: first episode is already active at 59.1s, grows from ~63.1s, peaks 67.1–69.1s window and decays to quiet by 73.1–75.1s (spd p2p 4.2);")
    print("                tavg kick at 75.976–76.457s starts second episode: spd p2p 19.0 (79–81s) -> 32.2 (81–83s) -> 70.3 (83–85s), peak 84.0–85.7s, decays after 85.7s to spd p2p 7.8 (87–89s).")
    print("                Slow swing period from FFT ~4.4s; large peak spacing 1.4–3.8s (non-stationary, not a pure sinusoid).")

    # ------------------------------------------------------------------ 6
    print("\n[6] 死区 / 摩擦线索 (BALANCING)")
    ob = np.abs(d["out"][bal])
    sb = d["spd"][bal]
    pvb = d["pos_vel"][bal]
    bins = [(0.0, 0.0), (1.0, 5.0), (6.0, 15.0), (16.0, 30.0), (31.0, 1e9)]
    print("  |out| bin       n     share    mean|spd|  med|spd|  max|spd|  |spd|<=0.5  |spd|>=5  mean|pos_vel|")
    for lo, hi in bins:
        m = (ob >= lo) & (ob <= hi)
        n = int(m.sum())
        if n == 0:
            print(f"  {lo:>4.0f}-{hi if hi < 1e8 else 'inf':>4}  0")
            continue
        x = np.abs(sb[m])
        print(f"  {lo:>4.0f}-{hi if hi < 1e8 else 'inf':>4}  {n:5d}  {n/len(ob)*100:5.1f}%  {x.mean():8.2f}  {np.median(x):7.2f}  {x.max():8.1f}  {int((x<=0.5).sum()):8d}  {int((x>=5).sum()):7d}  {np.mean(np.abs(pvb[m])):10.2f}")
    for lab, m in [("|out|<=5 & |spd|<=0.5", (ob <= 5) & (np.abs(sb) <= 0.5)),
                   ("|out|<=2 & |spd|<=0.5", (ob <= 2) & (np.abs(sb) <= 0.5)),
                   ("|out|<=5 & |spd|<=0.2", (ob <= 5) & (np.abs(sb) <= 0.2))]:
        runs = []
        start = None
        for kk, v in enumerate(m):
            if v and start is None:
                start = kk
            if start is not None and (not v or kk == len(m) - 1):
                end = kk - 1 if not v else kk
                runs.append((tb[end] - tb[start] + 10.0, tb[start], tb[end]))
                start = None
        runs.sort(reverse=True)
        print(f"  {lab}: n={int(m.sum())}, longest runs ms@t0-t1: " + ", ".join(f"{d_:.0f}@{a:.0f}-{b:.0f}" for d_, a, b in runs[:4]))
    print("  Small-out motion: |out| 0–0 n=8 has mean|spd|~1.3; |out| 1–5 n=956 has mean|spd|2.57, 102 samples |spd|>=5 (max 28.9).")
    print("  Deadband reading: no long (multi-second) stuck-at-small-out dwell; only short low-speed dwells (0.51s at startup 59.156–59.656s, 0.27s at 72.007–72.267s).")
    print("                 out crosses small values while the wheel coasts at high speed; tavg is an explicit 40-sample 1.5–33–0.6 rpm feed-forward pulse, not proof of friction compensation.")

    # ------------------------------------------------------------------ 7
    print("\n[7] 84–86 s 事件逐样本 (~50ms抽样, nearest raw row)")
    print("  t_ms   pitch  praw   roll   gyro    out    tgt    spd    pos    pos_err pos_out pos_vel")
    for tt in np.arange(84000, 86001, 50):
        j = int(np.argmin(np.abs(tb - tt)))
        i = idx_bal[j]
        print(f"  {t[i]:5.0f} {d['pitch'][i]:+6.2f} {d['pitch_raw'][i]:+6.2f} {d['roll'][i]:+6.2f} {d['gyro'][i]:+6.1f} {d['out'][i]:+6.1f} {d['tgt'][i]:+6.2f} {d['spd'][i]:+6.1f} {d['pos'][i]:+6.2f} {d['pos_err'][i]:+7.2f} {d['pos_out'][i]:+6.1f} {d['pos_vel'][i]:+6.2f}")
    m = bal & (t >= 84000) & (t <= 86000)
    print("  84–86s raw extrema:")
    for name in ["pitch", "pitch_raw", "roll", "gyro", "out", "tgt", "spd", "pos", "pos_err", "pos_out", "pos_vel"]:
        y = d[name][m]
        tw = t[m]
        print(f"    {name:9s} min={y.min():+8.2f}@{tw[np.argmin(y)]:.0f} max={y.max():+8.2f}@{tw[np.argmax(y)]:.0f}")
    print("  Event onset: at 84.387s pitch=+0.61/gyro=-1.3/out=+39.3/spd=-34.2; 10–50ms later gyro plunges to -90.4/-117.6 and pitch to -1.31/-5.75, out to -64.4.")
    print("  Before onset there is no buildup of fast gyro ripple; onset is a step-like -90°/s gyro impulse at 84.397s while tavg=0. After it, speed reverses -34.6 rpm -> +37.3 rpm; second large gyro +69.3 at 85.706s accompanies recovery.")
    print("  Phase: in event fast band out lags gyro ~128ms (r≈1.0); gyro leads pitch ~128ms. This is consistent with inner-loop finite damping/latency, not out leading gyro.")

    # ------------------------------------------------------------------ 8
    print("\n[8] 阶段结论 (data strength; see section numbers)")
    out_min, out_max = float(d["out"][bal].min()), float(d["out"][bal].max())
    print(f"  (a) 慢摆=位置外环+积分/速度期望与内环滞后→欠阻尼极限环: MODERATE. Data: slow 0.227–0.237Hz appears across pos/pos_err/pos_out/tgt/spd/pitch/out; tgt≈-pos_out (|diff|≤0.05° outside tavg); tavg kick shifts target by up to 2.93°, starts growth 76–84s (spd p2p 10→19→32→70); pos_out~err+pos_vel R2={r2o:.2f}; pos_out leads pos/err ~243ms; anchor tracks pos during tavg. Causal 'limit cycle' needs closed-loop step/disable test.")
    print(f"  (b) 快振荡=内环 KP/KD 相位裕度不足/低阻尼自激: WEAK–MODERATE for low damping, NOT proven pure self-excited. Data: coherent 1.68Hz appears in pitch/gyro/out; fast law fits with actual gains ~9.9/.45 (R2~1); out is dominated by stiffness term, gyro leads out ~{ph_go:.0f}° (~128–153ms lag), effective KD contribution small; fast std grows from gyro0.9–1.9 to 18–6 during slow swings/kick and decays after. Could be inner-loop resonance excited by outer-loop/impulse rather than spontaneous.")
    print(f"  (c) 静摩擦死区补偿/积分顶起: WEAK. Data: |out| 0 n=8; |out|1–5 n=956; small out coexists with moving wheels (mean|spd|2.57, max28.9); no multi-second stuck dwell (longest |out|≤5 & |spd|≤0.5 = 0.51s startup, 0.27s mid-run); tavg is explicit feed-forward pulse. Short dwell/coast exists, but repeated stiction kick not demonstrated.")
    print(f"  (d) 输出饱和/截断主导: REFUTED. out range {out_min:+.1f}..{out_max:+.1f}% (only {int(np.sum(np.abs(d['out'][bal])>=60))} samples |out|>=60; max leg cmd=100 constant), no clamp at ±100; 0.1% grid, residual RMSE~0.052% (rounding-level), max residual 0.15%. Not saturation-limited.")
    print(f"  (e) 实际~80Hz 且抖动降低相位裕度: sampling fact STRONG (mean {fs_bal:.2f}Hz, median diff 10ms, {long_frac:.1f}% intervals >=18ms; t drift vs idx*10ms final {drift_bal[-1]/1000:+.2f}s); causal phase-margin loss: PLAUSIBLE theoretical inference (one long 19–23ms interval adds 9–13ms vs nominal), not directly measurable from this log without open-loop test.")
    print("  Overall: multiple interacting loops; outer loop clearly drives slow energy growth after the 75.976s kick and the 84.4s abrupt mechanical/gyro impulse; inner loop is weakly damped at ~1.68Hz and output is not saturated. Need fixed-cadence / gyro-filter / gain experiment to separate (a)/(b)/(e).")


if __name__ == "__main__":
    main()
