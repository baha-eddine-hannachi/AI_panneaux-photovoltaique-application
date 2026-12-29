"""Labelling during acquisitions (Phase 2). Every staged fault is written here while it happens.

  python -m pvml.serve.label session-start --device site1-panel1 --default-label normal --note "panneau nettoyé"
  python -m pvml.serve.label start --device site1-panel1 --label dust --severity 0.10 --note "farine 20 g/m2"
  python -m pvml.serve.label stop  --device site1-panel1
  python -m pvml.serve.label add   --device site1-panel1 --label shading --from 2027-03-01T10:00:00+01:00 --to 2027-03-01T10:20:00+01:00 --severity 0.5
  python -m pvml.serve.label session-stop --device site1-panel1
  python -m pvml.serve.label list
"""
from __future__ import annotations

import argparse
import getpass
from datetime import datetime, timezone

from pvml import config
from pvml.data import quality, schema
from pvml.serve import store


def _ms(text: str | None) -> int:
    if text is None:
        return store.now_ms()
    return int(quality.parse_ts(text).timestamp() * 1000)


def _check(label: str, severity: float | None) -> None:
    if label not in schema.LABELS:
        raise SystemExit(f"label must be one of {schema.LABELS}")
    if severity is not None and not 0.0 <= severity <= 1.0:
        raise SystemExit("severity must be in [0, 1]")


def start(con, device: str, label: str, severity: float | None, note: str | None, at: str | None = None, operator: str | None = None) -> int:
    _check(label, severity)
    if con.execute("SELECT 1 FROM labels WHERE device_id=? AND end_ms IS NULL", (device,)).fetchone():
        raise SystemExit("a label is already open for this device: stop it first")
    cur = con.execute("INSERT INTO labels (device_id, start_ms, end_ms, label, severity, note, operator, created_ms) VALUES (?,?,NULL,?,?,?,?,?)",
                      (device, _ms(at), label, severity, note, operator or getpass.getuser(), store.now_ms()))
    return int(cur.lastrowid)


def stop(con, device: str, at: str | None = None) -> int:
    row = con.execute("SELECT id, start_ms FROM labels WHERE device_id=? AND end_ms IS NULL", (device,)).fetchone()
    if not row:
        raise SystemExit("no open label for this device")
    end = _ms(at)
    if end <= row[1]:
        raise SystemExit("end must be after start")
    con.execute("UPDATE labels SET end_ms=? WHERE id=?", (end, row[0]))
    return int(row[0])


def add(con, device: str, label: str, t_from: str, t_to: str, severity: float | None, note: str | None, operator: str | None = None) -> int:
    _check(label, severity)
    a, b = _ms(t_from), _ms(t_to)
    if b <= a:
        raise SystemExit("--to must be after --from")
    cur = con.execute("INSERT INTO labels (device_id, start_ms, end_ms, label, severity, note, operator, created_ms) VALUES (?,?,?,?,?,?,?,?)",
                      (device, a, b, label, severity, note, operator or getpass.getuser(), store.now_ms()))
    return int(cur.lastrowid)


def session_start(con, device: str, default_label: str, note: str | None, at: str | None = None, operator: str | None = None) -> str:
    if default_label not in ("normal", schema.UNKNOWN):
        raise SystemExit("default label of a session is 'normal' (panel inspected and clean) or 'unknown'")
    if con.execute("SELECT 1 FROM sessions WHERE device_id=? AND end_ms IS NULL", (device,)).fetchone():
        raise SystemExit("a session is already open for this device")
    t = _ms(at)
    sid = f"{device}-{datetime.fromtimestamp(t / 1000, tz=timezone.utc):%Y%m%dT%H%M%SZ}"
    con.execute("INSERT INTO sessions VALUES (?,?,?,NULL,?,?,?)", (sid, device, t, default_label, note, operator or getpass.getuser()))
    return sid


def session_stop(con, device: str, at: str | None = None) -> str:
    row = con.execute("SELECT session_id FROM sessions WHERE device_id=? AND end_ms IS NULL", (device,)).fetchone()
    if not row:
        raise SystemExit("no open session for this device")
    con.execute("UPDATE sessions SET end_ms=? WHERE session_id=?", (_ms(at), row[0]))
    return row[0]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", help="SQLite file (default: configs/ingest.yaml)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("start", "add"):
        p = sub.add_parser(name)
        p.add_argument("--device", required=True)
        p.add_argument("--label", required=True, choices=schema.LABELS)
        p.add_argument("--severity", type=float)
        p.add_argument("--note")
        if name == "add":
            p.add_argument("--from", dest="t_from", required=True)
            p.add_argument("--to", dest="t_to", required=True)
        else:
            p.add_argument("--at", help="ISO time with timezone (default: now)")
    for name in ("stop", "session-stop"):
        p = sub.add_parser(name)
        p.add_argument("--device", required=True)
        p.add_argument("--at")
    p = sub.add_parser("session-start")
    p.add_argument("--device", required=True)
    p.add_argument("--default-label", default="normal", choices=["normal", schema.UNKNOWN])
    p.add_argument("--note")
    p.add_argument("--at")
    sub.add_parser("list")
    args = ap.parse_args(argv)
    con = store.connect(config.resolve(args.db or config.load("ingest")["db_path"]))
    if args.cmd == "start":
        print("label", start(con, args.device, args.label, args.severity, args.note, args.at))
    elif args.cmd == "stop":
        print("closed label", stop(con, args.device, args.at))
    elif args.cmd == "add":
        print("label", add(con, args.device, args.label, args.t_from, args.t_to, args.severity, args.note))
    elif args.cmd == "session-start":
        print("session", session_start(con, args.device, args.default_label, args.note, args.at))
    elif args.cmd == "session-stop":
        print("closed session", session_stop(con, args.device, args.at))
    else:
        for row in con.execute("SELECT 'session', session_id, device_id, start_ms, end_ms, default_label, note FROM sessions "
                               "UNION ALL SELECT 'label', id, device_id, start_ms, end_ms, label || COALESCE(' sev=' || severity, ''), note FROM labels ORDER BY 4"):
            kind, ident, dev, a, b, lab, note = row
            fmt = lambda ms: "open" if ms is None else datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat(timespec="seconds")  # noqa: E731
            print(f"{kind:7s} {ident!s:32s} {dev:14s} {fmt(a)} -> {fmt(b)}  {lab}  {note or ''}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
