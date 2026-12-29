"""Versioned model bundles (audit problem 2): the joblib file carries everything needed to use it safely."""
from __future__ import annotations

import json
import platform
import warnings
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

BUNDLE_VERSION = 1


def library_versions() -> dict:
    import pvlib
    import sklearn
    import xgboost
    return {"python": platform.python_version(), "numpy": np.__version__, "pandas": pd.__version__, "scikit-learn": sklearn.__version__,
            "xgboost": xgboost.__version__, "joblib": joblib.__version__, "pvlib": pvlib.__version__}


def save_bundle(path: Path, model, *, task: str, features: list[str], units: dict, data_source: str, data_status: str,
                trained_on: dict, classes: list[str] | None = None, threshold: float | None = None, extra: dict | None = None) -> dict:
    from pvml.data.io import git_info  # noqa: PLC0415
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    meta = {
        "bundle_version": BUNDLE_VERSION, "task": task, "features": list(features), "classes": classes, "threshold": threshold,
        "units": units, "data_source": data_source, "data_status": data_status, "trained_on": trained_on,
        "versions": library_versions(), "git": git_info(), "created_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "model_type": type(model).__name__, **(extra or {}),
    }
    joblib.dump({**meta, "model": model}, path)
    if hasattr(model, "save_model"):            # portable copy, independent of pickle and of the scikit-learn version
        model.save_model(path.with_suffix(".xgb.json"))
        meta["portable_model"] = path.with_suffix(".xgb.json").name
    path.with_suffix(".json").write_text(json.dumps(meta, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    return meta


def load_bundle(path: Path, expect_task: str | None = None) -> dict:
    obj = joblib.load(path)
    if not isinstance(obj, dict) or obj.get("bundle_version") != BUNDLE_VERSION or "model" not in obj:
        raise ValueError(f"{path}: not a pvml bundle (legacy model? inspect it with scripts/inspect_joblib.py)")
    if expect_task and obj["task"] != expect_task:
        raise ValueError(f"{path}: task {obj['task']!r}, expected {expect_task!r}")
    now = library_versions()
    for lib in ("scikit-learn", "xgboost"):
        saved = obj["versions"].get(lib, "?")
        if saved.split(".")[:2] != now[lib].split(".")[:2]:
            warnings.warn(f"{path.name}: trained with {lib} {saved}, running {now[lib]}; prefer the portable .xgb.json or retrain", stacklevel=2)
    return obj


def check_features(bundle: dict, df: pd.DataFrame) -> pd.DataFrame:
    """Return the feature matrix in the training order, or raise with the missing names."""
    missing = [f for f in bundle["features"] if f not in df.columns]
    if missing:
        raise KeyError(f"input lacks features required by the model: {missing}")
    return df[bundle["features"]]
