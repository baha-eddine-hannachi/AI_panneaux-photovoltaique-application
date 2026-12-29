"""MQTT ingestion: JSON check, physical ranges, duplicates, out-of-order, packet loss from seq, rejected records kept.

  python -m pvml.serve.ingest                     # uses configs/ingest.yaml (broker, topics, SQLite path)
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import threading
import time
from datetime import datetime, timezone

from pvml import config
from pvml.data import quality
from pvml.serve import store


class Ingestor:
    """Transport-independent core (unit-tested without a broker)."""

    def __init__(self, con, qcfg: dict):
        self.con = con
        self.qcfg = qcfg
        self.lock = threading.Lock()

    @staticmethod
    def device_from_topic(topic: str) -> str:
        parts = topic.split("/")
        return f"{parts[1]}-{parts[2]}" if len(parts) >= 4 and parts[0] == "pv" else topic.replace("/", "-")

    def handle(self, topic: str, payload: bytes | str, now: datetime | None = None) -> str:
        """Process one message; returns 'stored', 'duplicate', 'status' or 'rejected:<reason>'."""
        now = now or datetime.now(timezone.utc)
        received = int(now.timestamp() * 1000)
        raw = payload.decode("utf-8", errors="replace") if isinstance(payload, bytes) else str(payload)
        device = self.device_from_topic(topic)
        with self.lock:
            if topic.endswith("/status"):
                self.con.execute("INSERT INTO device_status VALUES (?,?,?)", (device, raw.strip()[:32], received))
                return "status"
            try:
                msg = json.loads(raw)
                if not isinstance(msg, dict):
                    raise ValueError("not an object")
            except ValueError:
                return self._reject(received, topic, raw, "bad_json")
            ok, reason = quality.check_message(msg, self.qcfg, now)
            if not ok:
                return self._reject(received, topic, raw, reason)
            ts_ms = int(quality.parse_ts(msg["ts"]).timestamp() * 1000)
            seq = int(msg["seq"])
            cur = self.con.execute("INSERT OR IGNORE INTO telemetry VALUES (?,?,?,?,?,?,?,?,?)",
                                   (device, seq, ts_ms, float(msg["v"]), float(msg["i"]), float(msg["g"]), float(msg["t"]), str(msg.get("fw", ""))[:32], received))
            st = self.con.execute("SELECT last_seq, last_ts_ms FROM stream_state WHERE device_id=?", (device,)).fetchone()
            if cur.rowcount == 0:
                self.con.execute("UPDATE stream_state SET duplicates = duplicates + 1 WHERE device_id=?", (device,))
                return "duplicate"
            if st is None:
                self.con.execute("INSERT INTO stream_state (device_id, last_seq, last_ts_ms, received) VALUES (?,?,?,1)", (device, seq, ts_ms))
                return "stored"
            last_seq, last_ts = st
            upd = {"received": 1, "out_of_order": 0, "gaps": 0, "missing_estimate": 0, "reboots": 0}
            new_seq, new_ts = last_seq, last_ts
            if seq > last_seq:
                if seq > last_seq + 1:
                    upd["gaps"], upd["missing_estimate"] = 1, seq - last_seq - 1
                new_seq, new_ts = seq, ts_ms
            elif ts_ms > last_ts + 5000:          # counter went back while time moved on: the node rebooted
                upd["reboots"] = 1
                new_seq, new_ts = seq, ts_ms
            else:                                  # older message arriving late (buffer replay, QoS 1 retry)
                upd["out_of_order"] = 1
                if seq < last_seq:
                    self.con.execute("UPDATE stream_state SET missing_estimate = MAX(missing_estimate - 1, 0) WHERE device_id=?", (device,))
            self.con.execute("UPDATE stream_state SET last_seq=?, last_ts_ms=?, received=received+?, out_of_order=out_of_order+?, gaps=gaps+?, "
                             "missing_estimate=missing_estimate+?, reboots=reboots+? WHERE device_id=?",
                             (new_seq, new_ts, upd["received"], upd["out_of_order"], upd["gaps"], upd["missing_estimate"], upd["reboots"], device))
            return "stored"

    def _reject(self, received: int, topic: str, raw: str, reason: str) -> str:
        self.con.execute("INSERT INTO rejected (received_ms, topic, payload, reason) VALUES (?,?,?,?)", (received, topic, raw[:2000], reason))
        return f"rejected:{reason}"

    def stats(self) -> dict:
        with self.lock:
            rows = self.con.execute("SELECT device_id, received, duplicates, out_of_order, gaps, missing_estimate, reboots FROM stream_state").fetchall()
            rej = self.con.execute("SELECT reason, COUNT(*) FROM rejected GROUP BY reason").fetchall()
        out = {}
        for dev, rec, dup, ooo, gaps, miss, reb in rows:
            loss = 100.0 * miss / (rec + miss) if rec + miss else 0.0
            out[dev] = {"received": rec, "duplicates": dup, "out_of_order": ooo, "gaps": gaps, "missing_estimate": miss,
                        "packet_loss_pct": round(loss, 3), "reboots": reb}
        return {"devices": out, "rejected": dict(rej)}


def _safe_step(live) -> None:
    """Detection must never stop the ingestion."""
    try:
        live.step()
    except Exception as exc:  # noqa: BLE001
        print(f"live detection error (ingestion continues): {type(exc).__name__}: {exc}")


def run(cfg: dict, qcfg: dict, duration_s: float | None = None, stop: threading.Event | None = None, install_signals: bool = True) -> dict:
    import paho.mqtt.client as mqtt  # noqa: PLC0415

    con = store.connect(config.resolve(cfg["db_path"]))
    ing = Ingestor(con, qcfg)
    live = None
    if cfg.get("live_detection", {}).get("enabled"):
        from pvml.serve.live import LiveDetector  # noqa: PLC0415
        model_path = config.resolve(cfg["live_detection"]["model"])
        if model_path.exists():
            live = LiveDetector(con, model_path, config.load("panel"), config.load("windows"))
        else:
            print(f"live detection disabled: {model_path} not found")
    m = cfg["mqtt"]
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"pvml-ingest-{os.getpid()}")
    user = os.environ.get("PV_MQTT_USERNAME") or m.get("username")
    if user:
        client.username_pw_set(user, os.environ.get("PV_MQTT_PASSWORD"))

    def on_connect(cl, _ud, _flags, rc, _props=None):
        print(f"connected to {m['host']}:{m['port']} (rc={rc}); subscribing {m['telemetry_topic']} and {m['status_topic']}")
        cl.subscribe([(m["telemetry_topic"], m["qos"]), (m["status_topic"], m["qos"])])

    def on_message(_cl, _ud, msg):
        ing.handle(msg.topic, msg.payload)

    client.on_connect = on_connect
    client.on_message = on_message
    client.reconnect_delay_set(min_delay=1, max_delay=30)
    client.connect(m["host"], int(m["port"]), keepalive=30)
    client.loop_start()
    stop = stop or threading.Event()
    if install_signals:
        signal.signal(signal.SIGINT, lambda *_: stop.set())
        signal.signal(signal.SIGTERM, lambda *_: stop.set())
    t0 = time.time()
    next_live = time.time() + cfg.get("live_detection", {}).get("every_s", 30)
    try:
        while not stop.is_set() and (duration_s is None or time.time() - t0 < duration_s):
            stop.wait(1.0)
            if live and time.time() >= next_live:
                _safe_step(live)
                next_live = time.time() + cfg["live_detection"]["every_s"]
    finally:
        client.loop_stop()
        client.disconnect()
    if live:
        _safe_step(live)
    s = ing.stats()
    print(json.dumps(s, indent=1))
    return s


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--duration", type=float, help="stop after N seconds (tests, demos)")
    ap.add_argument("--db", help="override db_path")
    ap.add_argument("--port", type=int, help="override the broker port")
    ap.add_argument("--host", help="override the MQTT broker host")
    args = ap.parse_args(argv)
    over = {}
    if args.db:
        over["db_path"] = args.db
    if args.port:
        over["mqtt"] = {"port": args.port}
    if args.host:
        over.setdefault("mqtt", {})["host"] = args.host
    run(config.load("ingest", over or None), config.load("quality"), args.duration)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
