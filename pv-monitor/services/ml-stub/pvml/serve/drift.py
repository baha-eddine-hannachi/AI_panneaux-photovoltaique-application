"""Light drift monitoring: compare recent windows with the windows the model was trained on (PSI per feature).

  python -m pvml.serve.drift --model models/sim/classification_binary_sim_v1.joblib --current data/real/real_campaign_v1
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from pvml import config
from pvml.data import io
from pvml.features import windows
from pvml.models import bundle as bundle_mod

MODERATE, SIGNIFICANT = 0.1, 0.2
HEALTH = ["pr_mean", "v_rel", "i_rel", "r_app_rel"]      # level indicators of a healthy panel + sensors
MEDIAN_SHIFT_ALARM = 0.02                                 # and a relative median shift >= 2 % (PSI alone over-reacts on large samples)
CLEAR_CSI = 0.8                                           # health compared on clear-sky windows only (weather mix removed)


def psi(ref: np.ndarray, cur: np.ndarray, bins: int = 10) -> float:
    """Population stability index with quantile bins of the reference."""
    ref, cur = ref[np.isfinite(ref)], cur[np.isfinite(cur)]
    if len(ref) < 50 or len(cur) < 50:
        return float("nan")
    edges = np.unique(np.quantile(ref, np.linspace(0, 1, bins + 1)))
    if len(edges) < 3:
        return 0.0
    edges[0], edges[-1] = -np.inf, np.inf
    r = np.histogram(ref, edges)[0] / len(ref)
    c = np.histogram(cur, edges)[0] / len(cur)
    r, c = np.clip(r, 1e-4, None), np.clip(c, 1e-4, None)
    return float(np.sum((c - r) * np.log(c / r)))


def compare(ref: pd.DataFrame, cur: pd.DataFrame, features: list[str]) -> dict:
    rows = {}
    for f in features:
        v = psi(ref[f].to_numpy(dtype=float), cur[f].to_numpy(dtype=float))
        rows[f] = {"psi": None if np.isnan(v) else round(v, 4),
                   "level": "n/a" if np.isnan(v) else ("significant" if v >= SIGNIFICANT else "moderate" if v >= MODERATE else "stable"),
                   "ref_median": round(float(ref[f].median()), 4), "cur_median": round(float(cur[f].median()), 4)}
    return rows


def reference_windows(b: dict) -> pd.DataFrame:
    src = b["data_source"]
    d, stem = None, b["trained_on"]["task_table"].removesuffix(".parquet")
    for rel in config.load("data")[src].values():
        if rel and (config.resolve(rel) / f"{stem}.parquet").exists():
            d = config.resolve(rel)
    if d is None:
        raise FileNotFoundError(f"training table {stem}.parquet not found: regenerate the {src} datasets")
    w, _ = io.read_dataset(d, f"{stem}.parquet", f"{stem}_manifest.json")
    return w[w["split"] == "train"]


def run(model_path: Path, current_dir: Path, last_days: float | None = None) -> dict:
    b = bundle_mod.load_bundle(model_path)
    ref = reference_windows(b)
    tel, man = io.read_dataset(current_dir)
    if last_days:
        tel = tel[tel["timestamp"] >= tel["timestamp"].max() - pd.Timedelta(days=last_days)]
    cur = windows.build_windows(tel, config.load("panel"), config.load("windows"), assign_split=False)
    cur_src = sorted(set(cur["source"].astype(str)))
    # health indicators are compared on healthy-looking windows only: reference = normal training windows,
    # current = windows the model itself predicts normal (real data has no labels)
    if b["task"] == "classification" and b.get("mode") == "binary" and len(cur):
        score = b["model"].predict_proba(bundle_mod.check_features(b, cur))[:, 1]
        cur_ok = cur[score < b["threshold"]]
    else:
        cur_ok = cur
    ref_ok = ref[(ref["is_abnormal"] == 0) & (ref["csi"] >= CLEAR_CSI)]
    cur_ok = cur_ok[cur_ok["csi"] >= CLEAR_CSI]
    conditions = [f for f in b["features"] if f not in HEALTH]
    report = {"created_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"), "model": Path(model_path).name,
              "model_trained_on": b["data_source"], "current_dataset": man["dataset_name"], "current_sources": cur_src,
              "n_reference_windows": int(len(ref)), "n_current_windows": int(len(cur)), "n_current_clear_predicted_normal": int(len(cur_ok)),
              "train_serve_skew": b["data_source"] == "sim" and "real" in cur_src,
              "operating_conditions": compare(ref, cur, [f for f in conditions if f in cur]),
              "health_indicators_clear_normal_windows": compare(ref_ok, cur_ok, [f for f in HEALTH if f in cur])}
    for r in report["health_indicators_clear_normal_windows"].values():
        r["median_shift_rel"] = round(r["cur_median"] / r["ref_median"] - 1, 4) if r["ref_median"] else None
    flagged = [f for f, r in report["health_indicators_clear_normal_windows"].items()
               if r["level"] == "significant" and r["median_shift_rel"] is not None and abs(r["median_shift_rel"]) >= MEDIAN_SHIFT_ALARM]
    report["significant_drift"] = flagged
    report["conditions_shifted"] = [f for f, r in report["operating_conditions"].items() if r["level"] == "significant"]
    if report["train_serve_skew"]:
        report["advice"] = "modèle entraîné sur données simulées appliqué à des données réelles : réentraîner sur le réel"
    elif flagged:
        report["advice"] = "indicateurs de santé décalés sur les fenêtres normales : vérifier l'étalonnage des capteurs, puis réentraîner"
    elif report["conditions_shifted"]:
        report["advice"] = "conditions (saison, météo) différentes de l'entraînement : surveiller, réentraîner quand des données couvrent ces conditions"
    else:
        report["advice"] = "pas de dérive significative"
    return report


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", required=True)
    ap.add_argument("--current", required=True, help="telemetry dataset directory (any source)")
    ap.add_argument("--last-days", type=float)
    ap.add_argument("--out", help="write the JSON report here")
    args = ap.parse_args(argv)
    rep = run(config.resolve(args.model), config.resolve(args.current), args.last_days)
    txt = json.dumps(rep, indent=1, ensure_ascii=False)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(txt, encoding="utf-8")
    print(txt)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
