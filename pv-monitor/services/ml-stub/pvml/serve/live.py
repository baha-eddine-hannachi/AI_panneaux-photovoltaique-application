"""Live detection on the ingested stream: same window features and same model bundle as offline."""
from __future__ import annotations

import numpy as np
import pandas as pd

from pvml import config
from pvml.data.schema import epoch_ns
from pvml.models import bundle as bundle_mod
from pvml.serve import export, store


class LiveDetector:
    def __init__(self, con, model_path, panel: dict, wcfg: dict):
        self.con = con
        self.bundle = bundle_mod.load_bundle(model_path, expect_task="classification")
        if self.bundle.get("mode") != "binary":
            raise ValueError("live detection uses the binary classifier")
        self.name = model_path.name if hasattr(model_path, "name") else str(model_path)
        self.panel, self.wcfg = panel, wcfg
        self.qcfg = config.load("quality")
        self.tz = config.load("ingest")["default_timezone"]

    def step(self, now_ms: int | None = None) -> int:
        """Score every complete window not scored yet; returns the number of new decisions."""
        now_ms = now_ms or store.now_ms()
        ws = int(self.wcfg["window_s"]) * 1000
        ctx = (int(self.wcfg["context_windows"]) + 2) * ws
        added = 0
        for (device,) in self.con.execute("SELECT DISTINCT device_id FROM telemetry").fetchall():
            last = self.con.execute("SELECT MAX(window_start_ms) FROM detections WHERE device_id=? AND model=?", (device, self.name)).fetchone()[0]
            since = (last + ws - ctx) if last is not None else 0      # first pass: everything not scored yet
            tel = pd.read_sql_query("SELECT device_id, seq, ts_ms, v, i, g, t, fw FROM telemetry WHERE device_id=? AND ts_ms>=? ORDER BY ts_ms",
                                    self.con, params=(device, since))
            if tel.empty:
                continue
            source = "sim" if tel["fw"].fillna("").str.startswith("sim").any() else "real"
            df = export.to_schema(tel, pd.DataFrame(columns=["device_id", "start_ms", "end_ms", "label", "severity"]),
                                  pd.DataFrame(columns=["device_id", "start_ms", "end_ms", "session_id", "default_label"]),
                                  self.panel, self.qcfg, source, self.tz)
            from pvml.features.windows import build_windows  # noqa: PLC0415
            w = build_windows(df, self.panel, self.wcfg, assign_split=False)
            if w.empty:
                continue
            start_ms = epoch_ns(w["window_start"]) // 1_000_000
            w = w[(start_ms + ws <= now_ms) & ((start_ms > last) if last is not None else True)]
            if w.empty:
                continue
            X = bundle_mod.check_features(self.bundle, w)
            score = self.bundle["model"].predict_proba(X)[:, 1]
            abnormal = (score >= self.bundle["threshold"]).astype(int)
            rows = [(device, int(s), float(sc), int(a), self.name, self.bundle["data_status"])
                    for s, sc, a in zip(epoch_ns(w["window_start"]) // 1_000_000, score, abnormal)]
            self.con.executemany("INSERT OR REPLACE INTO detections VALUES (?,?,?,?,?,?)", rows)
            added += len(rows)
        return added


def latest(con, device: str, n: int = 10) -> list[dict]:
    rows = con.execute("SELECT window_start_ms, score, abnormal, model, data_status FROM detections WHERE device_id=? ORDER BY window_start_ms DESC LIMIT ?",
                       (device, n)).fetchall()
    return [{"window_start_ms": r[0], "score": round(r[1], 4), "abnormal": bool(r[2]), "model": r[3], "data_status": r[4]} for r in rows]


__all__ = ["LiveDetector", "latest", "np"]
