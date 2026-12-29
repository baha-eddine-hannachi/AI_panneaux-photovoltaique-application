"""Dataset files and their manifests (dataset_manifest.json): version, counts, balance, provenance."""
from __future__ import annotations

import hashlib
import json
import platform
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

from pvml import config
from pvml.data import quality, schema

MANIFEST = "dataset_manifest.json"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def git_info() -> dict:
    def run(*args):
        return subprocess.run(["git", *args], cwd=config.ROOT, capture_output=True, text=True, check=False).stdout.strip()
    commit = run("rev-parse", "HEAD")
    return {"commit": commit or None, "dirty": bool(run("status", "--porcelain", "--untracked-files=no")) if commit else None}


def describe_table(df: pd.DataFrame) -> dict:
    """Counts used in every manifest (also for task tables that keep label/source/session_id)."""
    out = {"rows": int(len(df))}
    if "source" in df:
        out["source_mix"] = {str(k): int(v) for k, v in df["source"].value_counts().items()}
    if "label" in df:
        out["label_counts"] = {str(k): int(v) for k, v in df["label"].value_counts().sort_index().items()}
    if "is_abnormal" in df:
        out["abnormal_rate"] = round(float((df["is_abnormal"] == 1).mean()), 6)
    ts_col = "timestamp" if "timestamp" in df else ("window_start" if "window_start" in df else None)
    if ts_col:
        out["date_range_utc"] = [df[ts_col].min().isoformat(), df[ts_col].max().isoformat()]
    if "session_id" in df:
        sessions = sorted(map(str, df["session_id"].unique()))
        out["sessions"] = {"count": len(sessions), "first": sessions[0] if sessions else None, "last": sessions[-1] if sessions else None}
    if "split" in df:
        out["split_rows"] = {str(k): int(v) for k, v in df["split"].value_counts().items()}
    return out


def write_dataset(df: pd.DataFrame, out_dir: Path, file_name: str, meta: dict) -> dict:
    """Write <out_dir>/<file_name>.parquet and the manifest; return the manifest."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f"{file_name}.parquet"
    df.to_parquet(path, index=False, compression="zstd")
    manifest = {
        **meta,
        "file": path.name,
        "sha256": sha256_file(path),
        "schema_version": schema.SCHEMA_VERSION,
        "created_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "git": git_info(),
        "python": platform.python_version(),
        "pandas": pd.__version__,
        **describe_table(df),
    }
    if "quality_flag" in df:
        manifest["quality_flag_counts"] = quality.counts(df["quality_flag"])
    if "seq" in df:
        manifest["packet_loss"] = quality.packet_loss(df)
    manifest_name = MANIFEST if meta.get("kind", "telemetry") == "telemetry" else f"{file_name}_manifest.json"
    (out_dir / manifest_name).write_text(json.dumps(manifest, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    return manifest


def read_dataset(out_dir: Path, file_name: str | None = None, manifest_name: str = MANIFEST, verify: bool = True) -> tuple[pd.DataFrame, dict]:
    out_dir = Path(out_dir)
    manifest = json.loads((out_dir / manifest_name).read_text(encoding="utf-8"))
    path = out_dir / (file_name or manifest["file"])
    if not path.exists():
        raise FileNotFoundError(f"{path} not found: regenerate it (make data) - manifests are versioned, parquet files are not")
    if verify and sha256_file(path) != manifest["sha256"]:
        raise ValueError(f"{path.name}: sha256 differs from its manifest (file changed after export)")
    return pd.read_parquet(path), manifest
