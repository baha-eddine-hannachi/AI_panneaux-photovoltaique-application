"""Physics-based simulator of the 3.5 W panel on its fixed load and of the ESP32 sensors (source = "sim").

Phase 1 only: everything produced here is SIMULATED and labelled so (source column, file names, manifests).
Chain: clear sky (pvlib) -> clouds (stochastic clear-sky index) -> plane-of-array irradiance -> module
temperature (Faiman + thermal lag) -> faults (dust, shading, short circuit, continuous severity) -> "true" panel
operating point (single-diode model with a hidden deviation from the datasheet) -> sensors (gain, offset,
noise, quantisation) -> transmission defects (packet loss, duplicates, spikes, stuck sensor) -> common schema.
"""
from __future__ import annotations

import numpy as np
import pandas as pd
import pvlib
from scipy.signal import lfilter

from pvml import physics
from pvml.data import derive, quality, schema

SEASON = {12: "winter", 1: "winter", 2: "winter", 3: "spring", 4: "spring", 5: "spring",
          6: "summer", 7: "summer", 8: "summer", 9: "autumn", 10: "autumn", 11: "autumn"}
DAY_TYPES = ("clear", "partly", "overcast")
LABEL_CODES = {name: k for k, name in enumerate(schema.LABELS)}   # normal 0, dust 1, shading 2, short_circuit 3
SIMULATOR_VERSION = "1.0"


def _slow_noise(rng, n, dt, knot_s, sd):
    """Smooth random signal: Gaussian values at knots every knot_s seconds, linearly interpolated."""
    k = int(np.ceil(n * dt / knot_s)) + 2
    knots = rng.normal(0.0, sd, k)
    return np.interp(np.arange(n) * dt / knot_s, np.arange(k), knots)


def _clear_sky_index(rng, day_type: str, n: int, dt: int, edge_s: float) -> np.ndarray:
    if day_type == "clear":
        return rng.uniform(0.93, 1.02) + _slow_noise(rng, n, dt, 1800, 0.01)
    if day_type == "overcast":
        return np.clip(rng.uniform(0.12, 0.40) + _slow_noise(rng, n, dt, 600, 0.05), 0.05, 0.7)
    # partly cloudy: alternating sun / cloud segments with exponential durations, smoothed edges
    mean_sun, mean_cloud = rng.uniform(120, 1200), rng.uniform(60, 600)
    k = np.empty(n)
    pos, sun = 0, rng.random() < 0.5
    while pos < n:
        dur = max(1, int(round(rng.exponential(mean_sun if sun else mean_cloud) / dt)))
        k[pos:pos + dur] = rng.uniform(1.0, 1.05) if sun else rng.uniform(0.2, 0.6)
        pos += dur
        sun = not sun
    width = max(1, int(round(edge_s / dt)))
    if width > 1:
        k = np.convolve(np.pad(k, (width // 2, width - 1 - width // 2), mode="edge"), np.ones(width) / width, mode="valid")
    return k + _slow_noise(rng, n, dt, 900, 0.01)


def _quantize(x, lsb):
    return np.round(x / lsb) * lsb if lsb else x


def simulate(sim: dict, panel: dict, qcfg: dict) -> tuple[pd.DataFrame, pd.DataFrame, dict]:
    """Return (telemetry in the common schema, table of fault episodes, metadata for the manifest)."""
    streams = [np.random.default_rng(s) for s in np.random.SeedSequence(sim["seed"]).spawn(6)]
    r_weather, r_amb, r_flt, r_sensor, r_defect, r_soil = streams
    inst = panel["installation"]
    tz = inst["timezone"]
    dt = int(sim["sample_period_s"])
    if 86400 % dt:
        raise ValueError("sample_period_s must divide 86400")
    n_day, days = 86400 // dt, int(sim["days"])
    n = n_day * days
    start = pd.Timestamp(sim["start_date"]).tz_localize(tz)
    times = start + pd.to_timedelta(np.arange(n, dtype=np.int64) * dt, unit="s")
    dates = pd.date_range(start.normalize(), periods=days, freq="D")

    # --- sun and clear sky on a 1-min grid, interpolated to the sampling period -------------------
    coarse = pd.date_range(start, start + pd.Timedelta(days=days), freq="60s")
    loc = pvlib.location.Location(inst["latitude"], inst["longitude"], tz=tz, altitude=inst.get("altitude_m", 10))
    sp = loc.get_solarposition(coarse)
    cs = loc.get_clearsky(coarse, model="simplified_solis", solar_position=sp)
    xc, xf = schema.epoch_ns(coarse).astype(float), schema.epoch_ns(times).astype(float)
    zen = np.interp(xf, xc, sp["apparent_zenith"].to_numpy())
    azi = np.interp(xf, xc, sp["azimuth"].to_numpy())
    ghi_cs = np.interp(xf, xc, cs["ghi"].to_numpy())
    dni_cs = np.interp(xf, xc, cs["dni"].to_numpy())
    dhi_cs = np.interp(xf, xc, cs["dhi"].to_numpy())
    tilt, surf_az, albedo = inst["tilt_deg"], inst["azimuth_deg"], inst["albedo"]
    poa_cs = pvlib.irradiance.get_total_irradiance(tilt, surf_az, zen, azi, dni_cs, ghi_cs, dhi_cs, albedo=albedo, model="isotropic")["poa_global"]
    poa_cs = np.clip(np.nan_to_num(np.asarray(poa_cs, dtype=float)), 0, None)

    # --- weather: day types (Markov chain on a monthly climatology) and clouds --------------------
    w = sim["weather"]
    day_types, prev = [], None
    for d in dates:
        if prev is not None and r_weather.random() < w["persistence"]:
            cur = prev
        else:
            cur = DAY_TYPES[r_weather.choice(3, p=w["day_type_probs"][SEASON[d.month]])]
        day_types.append(cur)
        prev = cur
    k = np.concatenate([_clear_sky_index(r_weather, dtp, n_day, dt, w["cloud_edge_s"]) for dtp in day_types])
    ghi = np.clip(k, 0, None) * ghi_cs
    doy = times.dayofyear.to_numpy()
    erbs = pvlib.irradiance.erbs(ghi, zen, doy)
    dni, dhi = np.nan_to_num(np.asarray(erbs["dni"], dtype=float)), np.nan_to_num(np.asarray(erbs["dhi"], dtype=float))
    poa = pvlib.irradiance.get_total_irradiance(tilt, surf_az, zen, azi, dni, ghi, dhi, albedo=albedo, model="isotropic")
    poa_g = np.clip(np.nan_to_num(np.asarray(poa["poa_global"], dtype=float)), 0, None)
    poa_b = np.clip(np.nan_to_num(np.asarray(poa["poa_direct"], dtype=float)), 0, None)
    beam_frac = np.where(poa_g > 1.0, np.minimum(poa_b / np.maximum(poa_g, 1e-9), 1.0), 0.0)
    # light actually converted by the panel vs light seen by the reference cell (different incidence-angle losses)
    op = sim.get("optics")
    if op:
        aoi = np.asarray(pvlib.irradiance.aoi(tilt, surf_az, zen, azi), dtype=float)
        iam_p = np.nan_to_num(np.asarray(pvlib.iam.ashrae(aoi, b=op["panel_iam_b0"]), dtype=float))
        iam_r = np.nan_to_num(np.asarray(pvlib.iam.ashrae(aoi, b=op["refcell_iam_b0"]), dtype=float))
        g_panel = poa_b * iam_p + (poa_g - poa_b) * op["panel_diffuse_iam"]
        g_ref = poa_b * iam_r + (poa_g - poa_b) * op["refcell_diffuse_iam"]
    else:
        g_panel = g_ref = poa_g

    # --- ambient, wind, module and cell temperature ---------------------------------------------
    a = sim["ambient"]
    sec_of_day = (np.arange(n) % n_day) * dt
    t_mean = a["annual_mean_c"] - a["annual_amplitude_c"] * np.cos(2 * np.pi * (doy - 20) / 365.25)
    amp = np.repeat(np.array([{"clear": 6.0, "partly": 4.5, "overcast": 2.5}[x] for x in day_types]), n_day)
    off = np.repeat(np.array([{"clear": 0.0, "partly": -0.5, "overcast": -1.5}[x] for x in day_types]), n_day)
    t_amb = t_mean + off + amp * np.sin(2 * np.pi * (sec_of_day / 3600.0 - 9.0) / 24.0) + _slow_noise(r_amb, n, dt, 10800, 1.0)
    wind = np.clip(a["wind_mean_ms"] + _slow_noise(r_amb, n, dt, 3600, 1.0), 0.3, 12.0)
    th, tm = panel["thermal_model"], sim["thermal"]
    t_ss = t_amb + poa_g / (th["u0"] + th["u1"] * wind)
    alpha = 1.0 - np.exp(-dt / tm["tau_s"])
    t_mod, _ = lfilter([alpha], [1.0, alpha - 1.0], t_ss, zi=[(1.0 - alpha) * t_ss[0]])
    t_cell = t_mod + tm["delta_t_cell_c"] * poa_g / 1000.0

    # --- faults ---------------------------------------------------------------------------------
    soil = np.zeros(n)
    shade = np.zeros(n)
    r_fault = np.full(n, np.inf)
    label = np.zeros(n, dtype=np.int8)
    severity = np.full(n, np.nan)
    events = []
    fc = sim["faults"]
    session_of_day = [f"{sim['device_id']}-{d:%Y%m%d}" for d in dates]
    r_load = panel["load"]["r_load_ohm"]

    nat = fc.get("natural_soiling")
    if nat:
        level, rate = 0.0, r_soil.uniform(*nat["rate_per_day"])
        for di, d in enumerate(dates):
            if r_soil.random() < nat["rain_prob_per_day"][SEASON[d.month]]:
                level, rate = 0.0, r_soil.uniform(*nat["rate_per_day"])
            else:
                level = min(level + rate, 0.6)
            sl = slice(di * n_day, (di + 1) * n_day)
            soil[sl] = level
            if level >= nat["label_threshold"]:
                label[sl] = LABEL_CODES["dust"]
                severity[sl] = level

    types = list(fc["types"])
    weights = np.array([fc["types"][x]["weight"] for x in types], dtype=float)
    weights /= weights.sum()
    for di in range(days):
        if r_flt.random() >= fc["fault_day_prob"]:
            continue
        base = di * n_day
        lit = np.flatnonzero(poa_cs[base:base + n_day] >= fc["window_min_poa"])
        if lit.size < 2:
            continue
        w0, w1 = int(lit[0]), int(lit[-1])
        placed: list[tuple[int, int]] = []
        for _ in range(int(r_flt.integers(fc["episodes_per_day"][0], fc["episodes_per_day"][1] + 1))):
            kind = types[r_flt.choice(len(types), p=weights)]
            spec = fc["types"][kind]
            for _try in range(20):
                dur = int(r_flt.uniform(*spec["duration_min"]) * 60 / dt)
                dur = max(1, min(dur, w1 - w0))
                s = int(r_flt.integers(w0, max(w0 + 1, w1 - dur + 1)))
                e = s + dur
                margin = int(300 / dt)
                if all(e + margin <= ps or s >= pe + margin for ps, pe in placed):
                    break
            else:
                continue
            placed.append((s, e))
            sl = slice(base + s, base + e)
            info = {"event_id": f"{session_of_day[di]}-{len(placed)}", "session_id": session_of_day[di], "label": kind,
                    "start_utc": times[base + s].tz_convert("UTC").isoformat(), "end_utc": times[base + e - 1].tz_convert("UTC").isoformat(),
                    "duration_s": dur * dt}
            if kind == "dust":
                sev = float(r_flt.uniform(*spec["severity"]))
                soil[sl] = 1.0 - (1.0 - soil[sl]) * (1.0 - sev)
                severity[sl] = sev
                info["severity"] = sev
            elif kind == "shading":
                sev = float(r_flt.uniform(*spec["severity"]))
                ramp = max(1, int(r_flt.uniform(*spec["ramp_min"]) * 60 / dt))
                pos = np.arange(dur)
                prof = np.minimum(1.0, np.minimum((pos + 1) / ramp, (dur - pos) / ramp))
                prof = np.clip(prof * sev + _slow_noise(r_flt, dur, dt, 120, 0.02) * (prof > 0.99), 0.0, 1.0)
                shade[sl] = prof
                severity[sl] = prof
                info["severity"] = sev
                info["ramp_s"] = ramp * dt
            else:  # short_circuit
                lo, hi = spec["r_fault_ohm"]
                rf = float(np.exp(r_flt.uniform(np.log(lo), np.log(hi))))
                r_fault[sl] = rf
                sev = 1.0 - (r_load * rf / (r_load + rf)) / r_load
                severity[sl] = sev
                info["severity"] = sev
                info["r_fault_ohm"] = rf
            label[sl] = LABEL_CODES[kind]
            events.append(info)

    # --- "true" panel electrical response ---------------------------------------------------------
    sdm = physics.fit_sdm(panel)
    tp = sim["true_panel"]
    true_sdm = physics.with_deviation(sdm, tp["i_l_factor"], tp["r_s_extra_ohm"])
    r_eff = np.where(np.isfinite(r_fault), r_load * r_fault / (r_load + np.where(np.isfinite(r_fault), r_fault, 1.0)), r_load)
    v_true, i_true = physics.operating_point(true_sdm, g_panel * (1.0 - soil), t_cell, r_eff, il_scale=1.0 - shade * beam_frac)

    # --- sensors ------------------------------------------------------------------------------------
    sc = sim["sensors"]
    gain = {c: 1.0 + r_sensor.normal(0.0, sc[c]["gain_error_sd"]) for c in ("v", "i", "g")}
    t_offset = r_sensor.normal(0.0, sc["t"]["offset_sd"])
    v_m = np.clip(_quantize(v_true * gain["v"] + r_sensor.normal(0, sc["v"]["noise_sd"], n), sc["v"]["lsb"]), 0.0, None)
    i_m = _quantize(i_true * gain["i"] + r_sensor.normal(0, sc["i"]["noise_sd"], n), sc["i"]["lsb"])
    drift = sim.get("sensor_drift", {}).get("g_gain_sd_per_day", 0.0)
    g_gain_t = gain["g"] * np.repeat(1.0 + np.cumsum(r_sensor.normal(0.0, drift, days)), n_day) if drift else gain["g"]
    g_m = np.round(g_ref * g_gain_t + r_sensor.normal(0, 1, n) * (sc["g"]["noise_rel_sd"] * g_ref + sc["g"]["noise_abs_sd"]), 1)
    t_m = _quantize(t_mod + t_offset + r_sensor.normal(0, sc["t"]["noise_sd"], n), sc["t"]["lsb"])

    # --- transmission and sensor defects --------------------------------------------------------------
    df_cfg = sim["defects"]
    n_spike = r_defect.binomial(n, df_cfg["spike_rate"])
    for idx in r_defect.choice(n, n_spike, replace=False):
        col = r_defect.integers(4)
        if col == 0:
            v_m[idx] = 32.76
        elif col == 1:
            i_m[idx] = 3.2
        elif col == 2:
            g_m[idx] = r_defect.choice([1800.0, -50.0])
        else:
            t_m[idx] = 125.0
    idx = r_defect.choice(n, r_defect.binomial(n, df_cfg["t_error_rate"]), replace=False)
    t_m[idx] = r_defect.choice([85.0, -127.0], idx.size)
    idx = r_defect.choice(n, r_defect.binomial(n, df_cfg.get("nan_rate", 0.0)), replace=False)
    half = idx.size // 2
    v_m[idx[:half]] = np.nan
    i_m[idx[half:]] = np.nan
    for di in range(days):
        for _ in range(r_defect.poisson(df_cfg["flatline_g_events_per_day"])):
            base = di * n_day
            lit = np.flatnonzero(poa_cs[base:base + n_day] >= 100)
            if lit.size < 2:
                continue
            s = base + int(r_defect.choice(lit))
            e = min(base + n_day, s + int(r_defect.uniform(*df_cfg["flatline_g_duration_min"]) * 60 / dt))
            g_m[s:e] = g_m[s]
    keep = np.ones(n, dtype=bool)
    n_bursts = r_defect.binomial(n, df_cfg["packet_loss_rate"] / df_cfg["packet_loss_burst_mean"])
    for s in r_defect.choice(n, n_bursts, replace=False):
        keep[s:s + r_defect.geometric(1.0 / df_cfg["packet_loss_burst_mean"])] = False
    kept = np.flatnonzero(keep)
    dup = np.sort(r_defect.choice(kept, r_defect.binomial(kept.size, df_cfg["duplicate_rate"]), replace=False))
    order = np.sort(np.concatenate([kept, dup]), kind="stable")   # a duplicate sits right after its original

    utc = times.tz_convert("UTC")
    df = pd.DataFrame({
        "timestamp": utc[order],
        "session_id": np.repeat(np.array(session_of_day), n_day)[order],
        "source": "sim",
        "device_id": sim["device_id"],
        "fw_version": sim["fw_version"],
        "seq": order.astype(np.int64),
        "v": v_m[order], "i": i_m[order], "g": g_m[order], "t": t_m[order],
        "label": np.array(schema.LABELS, dtype=object)[label[order]],
        "severity": severity[order],
    })
    df = derive.derive(df, panel)
    df["is_abnormal"] = schema.is_abnormal_from_label(df["label"])
    df["quality_flag"] = quality.flag(df, qcfg)
    df = schema.coerce(df)
    schema.validate(df, expected_source="sim")
    ev = pd.DataFrame(events)
    meta = {"day_types": dict(zip([f"{d:%Y-%m-%d}" for d in dates], day_types)),
            "sensor_calibration": {"gain_v": gain["v"], "gain_i": gain["i"], "gain_g": gain["g"], "t_offset_c": t_offset},
            "true_panel": tp, "simulator_version": SIMULATOR_VERSION}
    return df, ev, meta
