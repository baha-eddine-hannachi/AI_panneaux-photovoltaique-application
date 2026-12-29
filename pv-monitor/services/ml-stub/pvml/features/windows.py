"""30-second window features for classification and expected-power regression (any source).

Everything is computed from v, i, g, t and the timestamp only, i.e. from what the ESP32 node sends.
"""
from __future__ import annotations

import warnings

import numpy as np
import pandas as pd

from pvml import solar
from pvml.data import derive, schema, splits

LABEL_LIST = list(schema.LABELS) + [schema.UNKNOWN]


def build_windows(df: pd.DataFrame, panel: dict, wcfg: dict, assign_split: bool = True) -> pd.DataFrame:
    d = df[df["quality_flag"] == "ok"] if wcfg["drop_bad_quality"] else df
    d = d.sort_values(["device_id", "session_id", "timestamp"]).reset_index(drop=True)
    ws = int(wcfg["window_s"])
    sec = schema.epoch_ns(d["timestamp"]) // 1_000_000_000
    step = np.diff(sec)
    period = float(np.median(step[step > 0])) if (step > 0).any() else 1.0
    same = np.r_[False, (d["session_id"].to_numpy()[1:] == d["session_id"].to_numpy()[:-1]) & (d["device_id"].to_numpy()[1:] == d["device_id"].to_numpy()[:-1])]
    dt_s = np.r_[np.nan, step.astype(float)]
    dt_s[~same | (dt_s <= 0) | (dt_s > 3 * period)] = np.nan
    p, pe, g = (d[c].to_numpy(dtype=float) for c in ("p", "p_expected", "g"))
    floor = 0.02 * panel["stc"]["p_max_w"]
    dp = np.abs(np.r_[np.nan, np.diff(p)]) / dt_s / np.maximum(pe, floor)
    dg = np.abs(np.r_[np.nan, np.diff(g)]) / dt_s / 1000.0
    work = pd.DataFrame({
        "session_id": d["session_id"].to_numpy(), "device_id": d["device_id"].to_numpy(), "w": sec // ws,
        "timestamp": d["timestamp"], "source": d["source"].to_numpy(),
        "v": d["v"].to_numpy(dtype=float), "i": d["i"].to_numpy(dtype=float), "p": p, "g": g, "t": d["t"].to_numpy(dtype=float),
        "pe": pe, "pr": d["pr"].to_numpy(dtype=float), "dp": dp, "dg": dg, "pg": p * g, "p2": p * p, "g2": g * g,
        "severity": d["severity"].to_numpy(dtype=float),
    })
    lab = d["label"].astype(str).to_numpy()
    for name in LABEL_LIST:
        work[f"lab_{name}"] = (lab == name).astype(np.int32)
    agg = work.groupby(["session_id", "device_id", "w"], sort=True).agg(
        window_start=("timestamp", "min"), source=("source", "first"), n=("v", "size"),
        g_mean=("g", "mean"), t_mean=("t", "mean"), v_mean=("v", "mean"), v_std=("v", "std"), i_mean=("i", "mean"), i_std=("i", "std"),
        p_mean=("p", "mean"), p_std=("p", "std"), pe_mean=("pe", "mean"), pr_std=("pr", "std"), pr_min=("pr", "min"),
        dp_dt_max=("dp", "max"), dg_dt_max=("dg", "max"), s_p=("p", "sum"), s_g=("g", "sum"), s_pg=("pg", "sum"), s_p2=("p2", "sum"), s_g2=("g2", "sum"),
        severity=("severity", "mean"), **{f"lab_{x}": (f"lab_{x}", "sum") for x in LABEL_LIST},
    ).reset_index()
    agg["window_start"] = (agg["w"] * ws * 1_000_000_000).astype("datetime64[ns]").dt.tz_localize("UTC")
    agg["coverage"] = agg["n"] / (ws / period)
    agg = agg[(agg["coverage"] >= wcfg["min_coverage"]) & (agg["g_mean"] >= wcfg["g_min"])].reset_index(drop=True)

    n = agg["n"].to_numpy(dtype=float)
    cov = n * agg["s_pg"] - agg["s_p"] * agg["s_g"]
    var = (n * agg["s_p2"] - agg["s_p"] ** 2) * (n * agg["s_g2"] - agg["s_g"] ** 2)
    with np.errstate(invalid="ignore", divide="ignore"):
        agg["corr_pg"] = np.where(var > 1e-12, cov / np.sqrt(np.clip(var, 1e-12, None)), 0.0)
        agg["pr_mean"] = np.where(agg["pe_mean"] >= panel["derived"]["pr_min_expected_w"], agg["p_mean"] / agg["pe_mean"], np.nan)
    stc, r_load = panel["stc"], panel["load"]["r_load_ohm"]
    agg["v_ratio"] = agg["v_mean"] / stc["v_mp_v"]
    agg["i_ratio"] = agg["i_mean"] / (stc["i_mp_a"] * agg["g_mean"] / 1000.0)
    v_exp, i_exp = derive.expected_operating_point(panel, agg["g_mean"], agg["t_mean"])
    agg["v_rel"] = agg["v_mean"] / np.maximum(v_exp, 1e-3)
    agg["i_rel"] = agg["i_mean"] / np.maximum(i_exp, 1e-4)
    agg["r_app_rel"] = agg["v_mean"] / np.maximum(agg["i_mean"], 1e-4) / r_load
    agg["p_cv"] = agg["p_std"] / np.maximum(agg["p_mean"], 1e-3)
    centre = pd.DatetimeIndex(agg["window_start"]) + pd.Timedelta(seconds=ws / 2)
    agg["csi"] = agg["g_mean"] / np.maximum(solar.clear_sky_poa(centre, panel), 20.0)
    agg["aoi"] = solar.angle_of_incidence(centre, panel)

    # past-only context: mean pr of the previous windows of the same session (by window index, not row index)
    k = int(wcfg["context_windows"])
    prev = []
    w_arr, s_arr, pr_arr = agg["w"].to_numpy(), agg["session_id"].to_numpy(), agg["pr_mean"].to_numpy()
    for lag in range(1, k + 1):
        vals = np.full(len(agg), np.nan)
        for shift in range(lag, lag + k + 1):          # rows can be missing: search the row that is exactly `lag` windows back
            if shift >= len(agg):
                break
            ok = np.zeros(len(agg), dtype=bool)
            ok[shift:] = (w_arr[shift:] - w_arr[:-shift] == lag) & (s_arr[shift:] == s_arr[:-shift])
            fill = ok & np.isnan(vals)
            vals[fill] = np.r_[np.full(shift, np.nan), pr_arr[:-shift]][fill]
        prev.append(vals)
    prev = np.vstack(prev)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)      # all-NaN columns (first windows of a session)
        prev_mean = np.nanmean(prev, axis=0)
        agg["pr_ctx_mean"] = np.nanmean(np.vstack([prev, pr_arr]), axis=0)   # current + previous windows
    agg["pr_jump"] = agg["pr_mean"] - prev_mean

    counts = agg[[f"lab_{x}" for x in LABEL_LIST]].to_numpy()
    agg["label"] = np.array(LABEL_LIST, dtype=object)[counts.argmax(axis=1)]
    agg["purity"] = counts.max(axis=1) / agg["n"].to_numpy()
    agg["is_abnormal"] = schema.is_abnormal_from_label(agg["label"])
    agg.loc[agg["is_abnormal"] != 1, "severity"] = np.nan

    if assign_split:
        starts = agg.groupby("session_id")["window_start"].min()
        sc = wcfg["split"]
        mapping = splits.split_sessions(starts, sc["val_frac"], sc["test_frac"], sc["gap_sessions"])
        agg["split"] = agg["session_id"].map(mapping)
    drop = ["s_p", "s_g", "s_pg", "s_p2", "s_g2"] + [f"lab_{x}" for x in LABEL_LIST]
    agg = agg.drop(columns=drop).rename(columns={"pe_mean": "p_expected_mean"})
    agg["session_id"] = agg["session_id"].astype("string")
    agg["label"] = agg["label"].astype("string")
    return agg
