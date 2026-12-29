"""Metrics: detection (binary), per-fault, per-severity, per-event, regression, forecasting; bootstrap CIs by session."""
from __future__ import annotations

import numpy as np
import pandas as pd
from pvml.data.schema import epoch_ns
from sklearn.metrics import (average_precision_score, confusion_matrix, f1_score, fbeta_score, mean_absolute_error,
                             precision_score, r2_score, recall_score, roc_auc_score)


def _r(x, nd=4):
    return None if x is None or (isinstance(x, float) and not np.isfinite(x)) else round(float(x), nd)


def binary(y_true, y_pred, score=None) -> dict:
    y_true, y_pred = np.asarray(y_true).astype(int), np.asarray(y_pred).astype(int)
    tn, fp, fn, tp = confusion_matrix(y_true, y_pred, labels=[0, 1]).ravel()
    out = {"n": int(len(y_true)), "n_abnormal": int(y_true.sum()), "tp": int(tp), "fp": int(fp), "tn": int(tn), "fn": int(fn),
           "precision": _r(precision_score(y_true, y_pred, zero_division=0)), "recall": _r(recall_score(y_true, y_pred, zero_division=0)),
           "f1": _r(f1_score(y_true, y_pred, zero_division=0)), "f2": _r(fbeta_score(y_true, y_pred, beta=2, zero_division=0)),
           "false_alarm_rate": _r(fp / (fp + tn) if fp + tn else np.nan), "accuracy": _r((tp + tn) / len(y_true))}
    if score is not None and 0 < y_true.sum() < len(y_true):
        out["pr_auc"] = _r(average_precision_score(y_true, score))
        out["roc_auc"] = _r(roc_auc_score(y_true, score))
    return out


def tune_threshold(y, score, strategy: str = "max_fbeta", beta: float = 2.0, target_recall: float = 0.95) -> tuple[float, dict]:
    """Pick the decision threshold on VALIDATION data only."""
    y, score = np.asarray(y).astype(int), np.asarray(score, dtype=float)
    cand = np.unique(np.quantile(score, np.linspace(0, 1, 401)))
    best, best_val = 0.5, -1.0
    rows = []
    for c in cand:
        pred = (score >= c).astype(int)
        rec = recall_score(y, pred, zero_division=0)
        val = fbeta_score(y, pred, beta=beta, zero_division=0) if strategy == "max_fbeta" else (c if rec >= target_recall else -1)
        rows.append((c, rec))
        if val > best_val:
            best, best_val = float(c), float(val)
    return best, {"strategy": strategy, "beta": beta, "target_recall": target_recall, "objective_on_val": _r(best_val)}


def per_label_detection(labels, y_pred) -> dict:
    df = pd.DataFrame({"label": np.asarray(labels).astype(str), "pred": np.asarray(y_pred).astype(int)})
    out = {}
    for lab, g in df.groupby("label"):
        key = "flagged_pct" if lab == "normal" else "detected_pct"
        out[lab] = {"n_windows": int(len(g)), key: _r(100 * g["pred"].mean(), 2)}
    return out


def recall_vs_severity(labels, severity, y_pred, bins=(0, 0.05, 0.1, 0.2, 0.4, 0.7, 1.0)) -> list[dict]:
    df = pd.DataFrame({"label": np.asarray(labels).astype(str), "sev": np.asarray(severity, dtype=float), "pred": np.asarray(y_pred).astype(int)})
    df = df[df["label"] != "normal"].dropna(subset=["sev"])
    names = [f"{lo:g}-{hi:g}" for lo, hi in zip(bins[:-1], bins[1:])]
    df["bin"] = pd.cut(df["sev"], bins=list(bins), include_lowest=True, labels=names)
    out = []
    for (lab, b), g in df.groupby(["label", "bin"], observed=True):
        out.append({"label": lab, "severity_bin": str(b), "n_windows": int(len(g)), "detected_pct": _r(100 * g["pred"].mean(), 2)})
    return out


def events(w: pd.DataFrame, y_pred, window_s: int, max_gap_windows: int = 2) -> dict:
    """Group consecutive abnormal windows of the same label into events; detection rate and delay per label."""
    df = pd.DataFrame({"session_id": w["session_id"].astype(str).to_numpy(), "window_start": w["window_start"].to_numpy(),
                       "label": w["label"].astype(str).to_numpy(), "pred": np.asarray(y_pred).astype(int)})
    df = df.sort_values(["session_id", "window_start"]).reset_index(drop=True)
    widx = epoch_ns(df["window_start"]) // (window_s * 1_000_000_000)
    lab, ses = df["label"].to_numpy(), df["session_id"].to_numpy()
    new = np.r_[True, (lab[1:] != lab[:-1]) | (ses[1:] != ses[:-1]) | (np.diff(widx) > max_gap_windows)]
    df["event"] = np.cumsum(new)
    res = {}
    for lab, g in df[df["label"] != "normal"].groupby("label"):
        delays, detected = [], 0
        for _, e in g.groupby("event"):
            hit = e.index[e["pred"].to_numpy() == 1]
            if len(hit):
                detected += 1
                delays.append((pd.Timestamp(e.loc[hit[0], "window_start"]) - pd.Timestamp(e["window_start"].iloc[0])).total_seconds() + window_s)
        n_ev = int(g["event"].nunique())
        res[lab] = {"n_events": n_ev, "detected_events_pct": _r(100 * detected / n_ev, 1),
                    "median_delay_s": _r(np.median(delays), 0) if delays else None}
    normal = df[df["label"] == "normal"]
    hours = len(normal) * window_s / 3600.0
    res["false_alarms_per_daylight_hour"] = _r(normal["pred"].sum() / hours, 3) if hours else None
    return res


def bootstrap_by_group(groups, fn, n_boot: int = 1000, seed: int = 0) -> dict:
    """95 % interval of fn(index array) when whole groups (sessions/days) are resampled."""
    groups = np.asarray(groups)
    uniq = np.unique(groups)
    pos = {gid: np.flatnonzero(groups == gid) for gid in uniq}
    rng = np.random.default_rng(seed)
    vals = []
    for _ in range(n_boot):
        pick = rng.choice(uniq, size=len(uniq), replace=True)
        idx = np.concatenate([pos[x] for x in pick])
        v = fn(idx)
        if v is not None and np.isfinite(v):
            vals.append(v)
    if not vals:
        return {"low": None, "high": None, "n_groups": int(len(uniq))}
    return {"low": _r(np.percentile(vals, 2.5)), "high": _r(np.percentile(vals, 97.5)), "n_groups": int(len(uniq))}


def regression(y, yhat, p_max: float, daytime_frac: float, bands=(0.05, 0.10)) -> dict:
    y, yhat = np.asarray(y, dtype=float), np.asarray(yhat, dtype=float)
    err = yhat - y
    wape = np.abs(err).sum() / np.abs(y).sum()
    day = y >= daytime_frac * p_max
    rel = np.abs(err[day]) / y[day]
    out = {"n": int(len(y)), "mae_w": _r(np.abs(err).mean()), "rmse_w": _r(np.sqrt((err ** 2).mean())), "bias_w": _r(err.mean()),
           "r2": _r(r2_score(y, yhat)), "wape_pct": _r(100 * wape, 3), "accuracy_pct_100_minus_wape": _r(100 * (1 - wape), 3),
           "mape_daytime_pct": _r(100 * rel.mean(), 3), "n_daytime": int(day.sum()), "nmae_pct_of_pmax": _r(100 * np.abs(err).mean() / p_max, 3)}
    for b in bands:
        out[f"within_{int(b * 100)}pct_daytime"] = _r(100 * (rel <= b).mean(), 2)
    return out


def forecast(y, yhat, p_max: float, day_mask) -> dict:
    y, yhat, day = np.asarray(y, dtype=float), np.asarray(yhat, dtype=float), np.asarray(day_mask, dtype=bool)
    ok = np.isfinite(y) & np.isfinite(yhat)
    y, yhat, day = y[ok], yhat[ok], day[ok]
    e = yhat - y
    ed = e[day]
    return {"n_hours": int(len(y)), "mae_w": _r(np.abs(e).mean()), "rmse_w": _r(np.sqrt((e ** 2).mean())),
            "n_daytime_hours": int(day.sum()), "mae_daytime_w": _r(np.abs(ed).mean()), "rmse_daytime_w": _r(np.sqrt((ed ** 2).mean())),
            "nmae_daytime_pct_of_pmax": _r(100 * np.abs(ed).mean() / p_max, 3),
            "wape_daytime_pct": _r(100 * np.abs(ed).sum() / np.abs(y[day]).sum(), 3), "bias_daytime_w": _r(ed.mean())}


def mae_score(y_true, y_pred):
    return mean_absolute_error(y_true, y_pred)
