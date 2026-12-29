"""SQLite store of the raw telemetry, rejected messages, labels and acquisition sessions."""
from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS telemetry (
  device_id TEXT NOT NULL, seq INTEGER NOT NULL, ts_ms INTEGER NOT NULL,
  v REAL, i REAL, g REAL, t REAL, fw TEXT, received_ms INTEGER NOT NULL,
  PRIMARY KEY (device_id, seq, ts_ms)
);
CREATE INDEX IF NOT EXISTS telemetry_ts ON telemetry(device_id, ts_ms);
CREATE TABLE IF NOT EXISTS rejected (
  id INTEGER PRIMARY KEY AUTOINCREMENT, received_ms INTEGER NOT NULL, topic TEXT, payload TEXT, reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER,
  label TEXT NOT NULL, severity REAL, note TEXT, operator TEXT, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER,
  default_label TEXT NOT NULL DEFAULT 'unknown', note TEXT, operator TEXT
);
CREATE TABLE IF NOT EXISTS device_status (device_id TEXT NOT NULL, status TEXT NOT NULL, at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS detections (
  device_id TEXT NOT NULL, window_start_ms INTEGER NOT NULL, score REAL, abnormal INTEGER, model TEXT, data_status TEXT,
  PRIMARY KEY (device_id, window_start_ms, model)
);
CREATE TABLE IF NOT EXISTS stream_state (
  device_id TEXT PRIMARY KEY, last_seq INTEGER, last_ts_ms INTEGER, received INTEGER DEFAULT 0, duplicates INTEGER DEFAULT 0,
  out_of_order INTEGER DEFAULT 0, gaps INTEGER DEFAULT 0, missing_estimate INTEGER DEFAULT 0, reboots INTEGER DEFAULT 0
);
"""


def now_ms() -> int:
    return int(datetime.now(timezone.utc).timestamp() * 1000)


def connect(path: Path | str) -> sqlite3.Connection:
    path = Path(path)
    if str(path) != ":memory:":  # in-memory databases are used by the tests
        path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.executescript(SCHEMA)
    return con
