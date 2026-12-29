"""Data-quality checks shared by the datasets (batch) and the ingestion service (per message)."""
from __future__ import annotations

import math
from datetime import datetime, timezone

import numpy as np
import pandas as pd

from pvml.data import schema

OK = "ok"


def flag(df: pd.DataFrame, qcfg: dict) -> np.ndarray:
    """Return one quality string per row: 'ok' or codes joined by '|'.

    Codes: missing_<col>, range_<col>, t_sensor_error, duplicate, flatline_<col>.
    The frame must be sorted by device_id then timestamp (arrival duplicates kept adjacent).
    """
    n = len(df)
    masks: dict[str, np.ndarray] = {}
    for col, (lo, hi) in qcfg["physical_range"].items():
        x = df[col].to_numpy(dtype=float)
        masks[f"missing_{col}"] = np.isnan(x)
        masks[f"range_{col}"] = ~np.isnan(x) & ((x < lo) | (x > hi))
    t = df["t"].to_numpy(dtype=float)
    masks["t_sensor_error"] = np.isin(t, qcfg["ds18b20_error_values"])
    key = ["device_id", "seq"] if "seq" in df and df["seq"].notna().all() else ["device_id", "timestamp"]
    masks["duplicate"] = df.duplicated(subset=key, keep="first").to_numpy()

    dev = df["device_id"].to_numpy()
    same_dev = np.r_[False, dev[1:] == dev[:-1]]
    ts = schema.epoch_ns(df["timestamp"]) / 1e9
    period = float(np.median(np.diff(ts))) if n > 1 else 1.0
    period = period if period > 0 else 1.0
    need = max(2, int(round(qcfg["flatline"]["window_s"] / period)))
    for col, vmin in qcfg["flatline"]["min_value"].items():
        x = df[col].to_numpy(dtype=float)
        eq = np.r_[False, x[1:] == x[:-1]] & same_dev & (x > vmin)
        eq &= ~masks["duplicate"]
        run = np.cumsum(~eq)
        run_len = np.bincount(run)[run]
        masks[f"flatline_{col}"] = (run_len >= need) & (x > vmin)

    out = np.full(n, "", dtype=object)
    for code, m in masks.items():
        if m.any():
            cur = out[m]
            out[m] = np.where(cur == "", code, cur + "|" + code)
    out[out == ""] = OK
    return out


def counts(flags: pd.Series) -> dict[str, int]:
    """Number of rows carrying each code (a row may carry several)."""
    s = pd.Series(flags, dtype="string")
    exploded = s.str.split("|").explode()
    return {k: int(v) for k, v in exploded.value_counts().sort_index().items()}


def packet_loss(df: pd.DataFrame) -> dict:
    """Packet loss measured from the node's seq counter, per session and overall."""
    per = {}
    tot_exp = tot_rcv = 0
    for sid, grp in df.groupby("session_id", sort=True):
        seq = grp["seq"].dropna().astype("int64")
        if seq.empty:
            continue
        expected = int(seq.max() - seq.min() + 1)
        received = int(seq.nunique())
        per[str(sid)] = round(100.0 * (1 - received / expected), 4)
        tot_exp += expected
        tot_rcv += received
    return {"overall_pct": round(100.0 * (1 - tot_rcv / tot_exp), 4) if tot_exp else None, "per_session_pct": per}


def check_message(msg: dict, qcfg: dict, now: datetime | None = None) -> tuple[bool, str]:
    """Validate one telemetry message {ts, seq, v, i, g, t, fw}. Returns (accepted, reason)."""
    for key in ("ts", "seq", "v", "i", "g", "t"):
        if key not in msg:
            return False, f"missing_{key}"
    try:
        ts = parse_ts(msg["ts"])
    except (TypeError, ValueError):
        return False, "bad_ts"
    now = now or datetime.now(timezone.utc)
    if (ts - now).total_seconds() > qcfg["max_future_skew_s"]:
        return False, "ts_in_future"
    if not isinstance(msg["seq"], int) or isinstance(msg["seq"], bool) or msg["seq"] < 0:
        return False, "bad_seq"
    for col, (lo, hi) in qcfg["physical_range"].items():
        val = msg[col]
        if val is None or isinstance(val, bool) or not isinstance(val, (int, float)) or math.isnan(float(val)):
            return False, f"missing_{col}"
        if not lo <= float(val) <= hi:
            return False, f"range_{col}"
    return True, OK


def parse_ts(value) -> datetime:
    """Accept epoch seconds/milliseconds or ISO-8601 with timezone; always return aware UTC."""
    if isinstance(value, bool):
        raise TypeError("bool timestamp")
    if isinstance(value, (int, float)):
        sec = float(value) / 1000.0 if value > 1e11 else float(value)
        return datetime.fromtimestamp(sec, tz=timezone.utc)
    dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError("timestamp without timezone")
    return dt.astimezone(timezone.utc)
