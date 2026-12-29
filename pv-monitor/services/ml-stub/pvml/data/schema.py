"""One schema for simulated, public and real data (audit problem 1: hardware-compatible features only).

Only what the ESP32 node measures (v, i, g, t) plus values derived from them are allowed as inputs.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

SCHEMA_VERSION = "1.0"
SOURCES = ("sim", "public", "real")
LABELS = ("normal", "dust", "shading", "short_circuit")
UNKNOWN = "unknown"          # rows outside any labelled interval (real data, demo replay): never used for supervised training

# name -> (pandas dtype, unit, description shown in docs/data_schema.md)
COLUMNS: dict[str, tuple[str, str, str]] = {
    "timestamp":    ("datetime64[ns, UTC]", "UTC", "instant de mesure (horloge du nœud synchronisée par NTP)"),
    "session_id":   ("string", "", "session d'acquisition (simulation : une par jour)"),
    "source":       ("string", "", "sim, public ou real ; jamais mélangées sans le demander"),
    "device_id":    ("string", "", "identifiant du nœud ESP32"),
    "fw_version":   ("string", "", "version du firmware (simulation : version du simulateur ; rejeu : sim-replay)"),
    "seq":          ("Int64", "", "compteur de messages du nœud, sert à mesurer les pertes de paquets"),
    "v":            ("float64", "V", "tension du panneau sur la charge"),
    "i":            ("float64", "A", "courant du panneau"),
    "p":            ("float64", "W", "v × i"),
    "g":            ("float64", "W/m²", "éclairement dans le plan du panneau (cellule de référence)"),
    "t":            ("float64", "°C", "température de la face arrière (DS18B20)"),
    "p_expected":   ("float64", "W", "puissance d'un panneau sain au point de fonctionnement sur la charge fixe (modèle de la fiche technique)"),
    "pr":           ("float64", "-", "p / p_expected, vide si p_expected < 2 % de Pmax"),
    "label":        ("string", "", "normal, dust, shading, short_circuit ou unknown (non étiqueté)"),
    "is_abnormal":  ("int8", "", "0 normal, 1 anormal, -1 inconnu"),
    "severity":     ("float64", "-", "sévérité du défaut entre 0 et 1 quand elle est connue, sinon vide"),
    "quality_flag": ("string", "", "ok, ou un ou plusieurs codes séparés par une barre verticale (voir ci-dessous)"),
}
INPUT_COLUMNS = ("v", "i", "g", "t")


class SchemaError(ValueError):
    pass


def epoch_ns(values) -> np.ndarray:
    """Nanoseconds since epoch whatever the datetime resolution (pandas 3 uses s, ms, us or ns)."""
    return pd.DatetimeIndex(values).as_unit("ns").asi8


def is_abnormal_from_label(label: pd.Series) -> np.ndarray:
    lab = label.astype("string")
    return np.where(lab == "normal", 0, np.where(lab == UNKNOWN, -1, 1)).astype("int8")


def coerce(df: pd.DataFrame) -> pd.DataFrame:
    """Order columns and cast dtypes; raises if a column is missing."""
    missing = [c for c in COLUMNS if c not in df.columns]
    if missing:
        raise SchemaError(f"missing columns: {missing}")
    out = df[list(COLUMNS)].copy()
    for col, (dtype, _, _) in COLUMNS.items():
        if dtype.startswith("datetime64"):
            out[col] = pd.to_datetime(out[col], utc=True).astype("datetime64[ns, UTC]")
        else:
            out[col] = out[col].astype(dtype)
    return out


def validate(df: pd.DataFrame, expected_source: str | None = None, allow_mixed_sources: bool = False) -> None:
    """Raise SchemaError listing every violation."""
    errors: list[str] = []
    missing = [c for c in COLUMNS if c not in df.columns]
    if missing:
        raise SchemaError(f"missing columns: {missing}")
    for col, (dtype, _, _) in COLUMNS.items():
        if str(df[col].dtype) != dtype:
            errors.append(f"{col}: dtype {df[col].dtype}, expected {dtype}")
    sources = set(df["source"].dropna().unique())
    if not sources <= set(SOURCES):
        errors.append(f"unknown source values {sorted(sources - set(SOURCES))}")
    if expected_source is not None and sources - {expected_source}:
        errors.append(f"expected only source={expected_source}, found {sorted(sources)}")
    if len(sources) > 1 and not allow_mixed_sources:
        errors.append(f"mixed sources {sorted(sources)} (pass allow_mixed_sources=True explicitly)")
    labels = set(df["label"].dropna().unique())
    allowed = set(LABELS) | {UNKNOWN}
    if not labels <= allowed:
        errors.append(f"unknown labels {sorted(labels - allowed)}")
    if df["label"].isna().any():
        errors.append("label has missing values")
    if not np.array_equal(df["is_abnormal"].to_numpy(), is_abnormal_from_label(df["label"])):
        errors.append("is_abnormal is inconsistent with label")
    if df["timestamp"].isna().any():
        errors.append("timestamp has missing values")
    if df["quality_flag"].isna().any():
        errors.append("quality_flag has missing values")
    sev = df["severity"].to_numpy(dtype=float)
    if np.nanmin(sev, initial=0.0) < 0 or np.nanmax(sev, initial=0.0) > 1:
        errors.append("severity outside [0, 1]")
    if errors:
        raise SchemaError("; ".join(errors))


def describe() -> str:
    """Markdown table of the schema (used in docs)."""
    rows = ["| colonne | type | unité | description |", "|---|---|---|---|"]
    rows += [f"| `{c}` | {d} | {u} | {txt} |" for c, (d, u, txt) in COLUMNS.items()]
    return "\n".join(rows)
