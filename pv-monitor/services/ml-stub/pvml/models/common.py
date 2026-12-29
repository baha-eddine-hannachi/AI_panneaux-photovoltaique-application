"""Helpers shared by the task runners."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd

from pvml import config


def artefact_name(task: str, data: str, tag: str, mode: str | None = None) -> str:
    return f"{task}{'_' + mode if mode else ''}_{data}_{tag}"


def out_dirs(name: str, data: str) -> tuple[Path, Path]:
    return config.resolve(f"models/{data}"), config.resolve(f"reports/{data}/{name}")


def write_json(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, indent=2, ensure_ascii=False, default=_default), encoding="utf-8")


def _default(o):
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return float(o)
    if isinstance(o, (pd.Timestamp,)):
        return o.isoformat()
    return str(o)
