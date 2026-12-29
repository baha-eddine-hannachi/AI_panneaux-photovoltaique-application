"""One entry point per task.

  python -m pvml.train --task classification --data sim              # provisional, simulated
  python -m pvml.train --task classification --data sim --mode multiclass
  python -m pvml.train --task all --data real --final                # Phase 2: refuses if the test set is not 100 % real
"""
from __future__ import annotations

import argparse
import json
import sys

from pvml import config
from pvml.data import io
from pvml.data.build import build_tasks, task_paths
from pvml.eval.guard import FinalMetricsRefused
from pvml.models import classification, forecast, regression


def _load_task(data: str, kind: str, rebuild: bool):
    paths = task_paths(data)
    if kind not in paths:
        raise SystemExit(f"no {kind} dataset configured for source={data} in configs/data.yaml")
    d, stem = paths[kind]
    if rebuild or not (d / f"{stem}.parquet").exists():
        build_tasks(data, "windows" if kind == "windows" else "forecasting")
    df, man = io.read_dataset(d, f"{stem}.parquet", f"{stem}_manifest.json")
    prov = {"task_table": man["file"], "task_table_sha256": man["sha256"], **man.get("built_from", {})}
    return df, prov


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="python -m pvml.train", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--task", choices=["classification", "regression", "forecasting", "all"], required=True)
    ap.add_argument("--data", choices=["sim", "real"], required=True)
    ap.add_argument("--mode", choices=["binary", "multiclass"], help="classification only: overrides configs/classification.yaml")
    ap.add_argument("--final", action="store_true", help="final report: refused unless the test set is 100 %% real")
    ap.add_argument("--tag", default="v1")
    ap.add_argument("--rebuild", action="store_true", help="rebuild the task tables from telemetry first")
    args = ap.parse_args(argv)
    panel, wcfg = config.load("panel"), config.load("windows")
    tasks = ["classification", "regression", "forecasting"] if args.task == "all" else [args.task]
    summary = {}
    try:
        for task in tasks:
            if task in ("classification", "regression"):
                w, prov = _load_task(args.data, "windows", args.rebuild)
                if task == "classification":
                    ccfg = config.load("classification", {"mode": args.mode} if args.mode else None)
                    r = classification.run(w, ccfg, wcfg, args.data, args.final, args.tag, prov)
                    m = r["model"] if r["mode"] == "binary" else r["model"]["as_detector"]
                    summary[r["artefact"]] = {"status": r["status"], **{k: m.get(k) for k in ("recall", "precision", "f1", "pr_auc", "false_alarm_rate")}}
                    if r["mode"] == "multiclass":
                        summary[r["artefact"]]["macro_f1"] = r["model"]["macro_f1"]
                else:
                    r = regression.run(w, config.load("regression"), panel, wcfg, args.data, args.final, args.tag, prov)
                    m = r["test_normal"]["xgboost (g, t)"]
                    summary[r["artefact"]] = {"status": r["status"], **{k: m[k] for k in ("mae_w", "rmse_w", "r2", "wape_pct", "mape_daytime_pct")},
                                              "residual_recall": r["residual_detector"]["recall"], "residual_far": r["residual_detector"]["false_alarm_rate"]}
            else:
                long, prov = _load_task(args.data, "forecasting", args.rebuild)
                r = forecast.run(long, config.load("forecasting"), panel, args.data, args.final, args.tag, prov)
                summary[r["artefact"]] = {"status": r["status"], **{h: {"rmse_day_w": b["model"]["rmse_daytime_w"], "skill_vs_smart": b["skill_vs_baselines_daytime_rmse"]["persistance de l'indice de ciel clair"]}
                                                                    for h, b in r["per_horizon"].items()}}
    except FinalMetricsRefused as exc:
        print(f"REFUSED: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(summary, indent=1, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
