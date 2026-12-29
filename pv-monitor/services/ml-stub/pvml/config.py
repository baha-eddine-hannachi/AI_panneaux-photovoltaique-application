"""Configuration loading. Every number used by the pipeline comes from configs/*.yaml."""
from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[2]
CONFIG_DIR = ROOT / "configs"


def load(name: str, overrides: dict[str, Any] | None = None, config_dir: Path | None = None) -> dict[str, Any]:
    """Load configs/<name>.yaml and apply nested overrides (used by tests and the CLI)."""
    path = (config_dir or CONFIG_DIR) / f"{name}.yaml"
    with path.open(encoding="utf-8") as fh:
        cfg = yaml.safe_load(fh)
    base_name = cfg.pop("extends", None)
    if base_name:  # simple inheritance: the child only lists the keys it changes
        cfg = deep_update(load(base_name, config_dir=config_dir), cfg)
    if overrides:
        cfg = deep_update(copy.deepcopy(cfg), overrides)
    return cfg


def deep_update(base: dict[str, Any], upd: dict[str, Any]) -> dict[str, Any]:
    for key, value in upd.items():
        if isinstance(value, dict) and isinstance(base.get(key), dict):
            deep_update(base[key], value)
        else:
            base[key] = value
    return base


def resolve(path: str | Path) -> Path:
    """Paths in configs are relative to the repository root (portable: no absolute Windows paths)."""
    p = Path(path)
    return p if p.is_absolute() else ROOT / p
