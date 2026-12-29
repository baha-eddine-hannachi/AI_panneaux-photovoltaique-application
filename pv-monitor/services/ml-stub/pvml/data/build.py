"""Build task tables (windows for classification/regression, hourly features for forecasting) from telemetry."""
from __future__ import annotations

import time

from pvml import config
from pvml.data import io, schema
from pvml.features import forecasting, windows


def task_paths(source: str) -> dict:
    """Directory and file stem of each task table for a source, from configs/data.yaml."""
    data_cfg = config.load("data")[source]
    out = {}
    for kind, key, suffix in (("windows", "campaign", "windows"), ("forecasting", "longterm", "hourly_features")):
        rel = data_cfg[key]
        if rel:
            d = config.resolve(rel)
            out[kind] = (d, f"{d.name}_{suffix}")
    return out


def build_tasks(source: str, which: str = "all") -> dict:
    data_cfg = config.load("data")[source]
    panel = config.load("panel")
    done = {}
    jobs = []
    if which in ("all", "windows"):
        jobs.append(("windows", data_cfg["campaign"]))
    if which in ("all", "forecasting"):
        jobs.append(("forecasting", data_cfg["longterm"]))
    for kind, rel in jobs:
        if rel is None:
            print(f"[{source}] no dataset configured for {kind}: skipped")
            continue
        ds_dir = config.resolve(rel)
        tel, man = io.read_dataset(ds_dir)
        schema.validate(tel, expected_source=source)
        name = man["dataset_name"]
        t0 = time.time()
        parent = {"dataset_name": name, "telemetry_sha256": man["sha256"], "telemetry_git": man.get("git"), "data_status": man.get("data_status")}
        if kind == "windows":
            wcfg = config.load("windows")
            w = windows.build_windows(tel, panel, wcfg)
            m = io.write_dataset(w, ds_dir, f"{name}_windows", {"kind": "windows", "built_from": parent, "config": wcfg})
        else:
            fcfg = config.load("forecasting")
            hours = forecasting.hourly(tel, panel, fcfg)
            long = forecasting.features(hours, panel, fcfg)
            m = io.write_dataset(long, ds_dir, f"{name}_hourly_features", {"kind": "forecasting", "built_from": parent, "config": fcfg,
                                                                            "hours": int(len(hours)), "valid_hours": int(hours["valid"].sum())})
        print(f"[{source}] {kind}: {m['rows']} rows, splits {m.get('split_rows')} ({time.time() - t0:.1f} s) -> {ds_dir.name}/{m['file']}")
        done[kind] = m
    return done
