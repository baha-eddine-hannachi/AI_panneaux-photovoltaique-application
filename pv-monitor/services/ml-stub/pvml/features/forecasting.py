"""Hourly series and direct multi-horizon features for production forecasting (1 to 24 h ahead).

Rule: a feature for issue hour tau may only use measurements of hours <= tau. The only "future" inputs are
deterministic functions of time (calendar, clear-sky power from astronomy), known in advance.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from pvml import solar
from pvml.data import schema, splits

BASE_FEATURES = ["p_same_hour_yday", "p_same_hour_2d", "e_last24", "k_last3", "k_last_day", "g_lag0", "g_mean24", "t_lag0",
                 "p_cs_target", "hour_sin", "hour_cos", "doy_sin", "doy_cos", "horizon_h"]


def hourly(df: pd.DataFrame, panel: dict, fcfg: dict) -> pd.DataFrame:
    """One row per UTC hour: mean p, g, t of quality-ok rows, coverage, validity of the hour as a target."""
    d = df[df["quality_flag"] == "ok"]
    sec = schema.epoch_ns(d["timestamp"]) // 1_000_000_000
    step = np.diff(np.unique(sec))
    period = float(np.median(step)) if step.size else 60.0
    h = d.assign(hour=d["timestamp"].dt.floor("1h"), excluded=d["label"].isin(fcfg["exclude_labels"]).astype(float))
    agg = h.groupby("hour").agg(p=("p", "mean"), g=("g", "mean"), t=("t", "mean"), n=("p", "size"), excluded_frac=("excluded", "mean"),
                                abnormal_frac=("is_abnormal", lambda s: float((s == 1).mean())), source=("source", "first"))
    full = pd.date_range(df["timestamp"].min().floor("1h"), df["timestamp"].max().floor("1h"), freq="1h", tz="UTC")
    agg = agg.reindex(full)
    agg.index.name = "hour"
    agg["coverage"] = agg["n"].fillna(0) / (3600.0 / period)
    agg["valid"] = (agg["coverage"] >= fcfg["min_coverage"]) & (agg["excluded_frac"].fillna(1.0) < 0.5)
    agg["source"] = agg["source"].ffill().bfill()
    agg["p_cs"] = solar.clear_sky_power_hourly(full, panel)
    return agg


def features(hourly_df: pd.DataFrame, panel: dict, fcfg: dict) -> pd.DataFrame:
    """Long table: one row per (issue hour, horizon), with features, target and split."""
    H = hourly_df
    p = H["p"].where(H["valid"])                       # invalid hours are unknown, never imputed
    p_cs = H["p_cs"]
    thr = fcfg["daytime_min_fraction_pmax"] * panel["stc"]["p_max_w"]
    k_hour = (p / p_cs).where(p_cs >= thr)
    idx = H.index
    out = []
    for hz in fcfg["horizons_h"]:
        f = pd.DataFrame(index=idx)
        for lag in fcfg["lags_h"]:
            f[f"p_lag{lag}"] = p.shift(lag)
        f["p_same_hour_yday"] = p.shift(24 - hz)
        f["p_same_hour_2d"] = p.shift(48 - hz)
        f["e_last24"] = p.rolling(24, min_periods=18).mean()
        f["k_last3"] = k_hour.rolling(3, min_periods=1).mean()
        f["k_last_day"] = p.rolling(24, min_periods=18).sum() / p_cs.where(p.notna()).rolling(24, min_periods=18).sum()
        f["g_lag0"] = H["g"].where(H["valid"])
        f["g_mean24"] = f["g_lag0"].rolling(24, min_periods=18).mean()
        f["t_lag0"] = H["t"].where(H["valid"])
        target_time = idx + pd.Timedelta(hours=hz)
        f["p_cs_target"] = p_cs.shift(-hz)
        hour = target_time.hour + 0.5
        doy = target_time.dayofyear
        f["hour_sin"], f["hour_cos"] = np.sin(2 * np.pi * hour / 24), np.cos(2 * np.pi * hour / 24)
        f["doy_sin"], f["doy_cos"] = np.sin(2 * np.pi * doy / 365.25), np.cos(2 * np.pi * doy / 365.25)
        f["horizon_h"] = hz
        f["y"] = p.shift(-hz)
        f["issue_time"] = idx
        f["target_time"] = target_time
        # baselines (computed from the same past-only inputs)
        f["base_persistence"] = p
        f["base_seasonal"] = f["p_same_hour_yday"]
        k_ref = f["k_last3"].fillna(f["k_last_day"]).fillna(1.0).clip(0, 1.3)
        f["base_smart"] = k_ref * f["p_cs_target"]
        f["source"] = H["source"]
        out.append(f.reset_index(drop=True))
    long = pd.concat(out, ignore_index=True)
    long = long[long["p_cs_target"].notna()].reset_index(drop=True)
    sc = fcfg["split"]
    long["split"] = splits.split_time(long["issue_time"], sc["val_frac"], sc["test_frac"], pd.Timedelta(hours=sc["gap_hours"]))
    return long


def feature_columns(fcfg: dict) -> list[str]:
    return [f"p_lag{lag}" for lag in fcfg["lags_h"]] + BASE_FEATURES
