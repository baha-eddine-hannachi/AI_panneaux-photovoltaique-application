"""Export the ingested real telemetry to the common schema (source = real), labels and sessions joined.

Called by: python scripts/build_dataset.py --source real [--db data/real/ingest.sqlite] [--name real_campaign_v1]
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd

from pvml import config
from pvml.data import derive, io, quality, schema
from pvml.serve import store


def load_tables(con) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    tel = pd.read_sql_query("SELECT device_id, seq, ts_ms, v, i, g, t, fw FROM telemetry ORDER BY device_id, ts_ms, seq", con)
    labels = pd.read_sql_query("SELECT * FROM labels ORDER BY created_ms", con)
    sessions = pd.read_sql_query("SELECT * FROM sessions ORDER BY start_ms", con)
    return tel, labels, sessions


def to_schema(tel: pd.DataFrame, labels: pd.DataFrame, sessions: pd.DataFrame, panel: dict, qcfg: dict, source: str, tz: str) -> pd.DataFrame:
    if tel.empty:
        raise ValueError("no telemetry to export")
    ts = pd.to_datetime(tel["ts_ms"], unit="ms", utc=True)
    now_ms = store.now_ms()
    session_id = (tel["device_id"] + "-" + ts.dt.tz_convert(tz).dt.strftime("%Y%m%d")).to_numpy(dtype=object)
    label = np.full(len(tel), schema.UNKNOWN, dtype=object)
    severity = np.full(len(tel), np.nan)
    t_ms, dev = tel["ts_ms"].to_numpy(), tel["device_id"].to_numpy()
    for s in sessions.itertuples():                      # operator-declared sessions, with their default state
        m = (dev == s.device_id) & (t_ms >= s.start_ms) & (t_ms <= (s.end_ms if pd.notna(s.end_ms) else now_ms))
        session_id[m] = s.session_id
        label[m] = s.default_label
    for lab in labels.itertuples():                      # explicit intervals override the session default (later wins)
        m = (dev == lab.device_id) & (t_ms >= lab.start_ms) & (t_ms <= (lab.end_ms if pd.notna(lab.end_ms) else now_ms))
        label[m] = lab.label
        severity[m] = lab.severity if pd.notna(lab.severity) else np.nan
    severity[label == "normal"] = np.nan
    df = pd.DataFrame({"timestamp": ts, "session_id": session_id, "source": source, "device_id": tel["device_id"], "fw_version": tel["fw"].fillna(""),
                       "seq": tel["seq"].astype("int64"), "v": tel["v"], "i": tel["i"], "g": tel["g"], "t": tel["t"], "label": label, "severity": severity})
    df = df.sort_values(["device_id", "timestamp", "seq"]).reset_index(drop=True)
    df = derive.derive(df, panel)
    df["is_abnormal"] = schema.is_abnormal_from_label(df["label"])
    df["quality_flag"] = quality.flag(df, qcfg)
    df = schema.coerce(df)
    schema.validate(df, expected_source=source)
    return df


def export_real(db: Path, name: str, demo: bool = False) -> dict:
    con = store.connect(db)
    tel, labels, sessions = load_tables(con)
    replayed = tel["fw"].fillna("").str.startswith("sim")
    if replayed.any() and not demo:
        raise ValueError(f"{int(replayed.sum())} rows come from the simulator replay (fw 'sim-*'): they can never be exported as real data. "
                         "Use a separate database for demos, or export with demo=True (written under data/sim/).")
    source = "sim" if demo else "real"
    panel, qcfg, icfg = config.load("panel"), config.load("quality"), config.load("ingest")
    df = to_schema(tel, labels, sessions, panel, qcfg, source, icfg["default_timezone"])
    out_dir = config.resolve(f"data/{source}/{name}")
    manifest = io.write_dataset(df, out_dir, f"{name}_telemetry", {
        "kind": "telemetry", "dataset_name": name, "version": name.rsplit("_v", 1)[-1] if "_v" in name else "1",
        "data_status": "SIMULATED replay (demo) - not real measurements" if demo else "REAL measurements (ESP32)",
        "exported_from": str(Path(db).name), "n_label_intervals": int(len(labels)), "n_sessions_declared": int(len(sessions)),
        "rejected_at_ingestion": dict(con.execute("SELECT reason, COUNT(*) FROM rejected GROUP BY reason").fetchall()),
    })
    labels.to_csv(out_dir / f"{name}_labels.csv", index=False)
    sessions.to_csv(out_dir / f"{name}_sessions.csv", index=False)
    return manifest
