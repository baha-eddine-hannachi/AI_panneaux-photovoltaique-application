"""Demo mode: publish SIMULATED telemetry to MQTT in the firmware format (fw = 'sim-replay', never exportable as real).

  python -m pvml.serve.replay --dataset data/sim/sim_campaign_1hz_v1 --start "2026-04-07T09:30:00Z" --minutes 20 --speed 60
  python -m pvml.serve.replay ... --inject-defects     # adds duplicates, late messages, bad JSON, out-of-range values
"""
from __future__ import annotations

import argparse
import json
import time
from datetime import datetime, timezone

import numpy as np
import pandas as pd

from pvml import config
from pvml.data import io

FW = "sim-replay-1.0"


def messages(df: pd.DataFrame, shift_to_now: bool, inject_defects: bool, seed: int = 0) -> list[tuple[str, str]]:
    """List of (kind, payload) in publishing order."""
    if shift_to_now:
        # shift by whole days: the time of day (hence sun position, csi, aoi features) is preserved
        days = (pd.Timestamp.now(tz="UTC") - df["timestamp"].iloc[-1]).days
        ts = df["timestamp"] + pd.Timedelta(days=days)
    else:
        ts = df["timestamp"]
    out = []
    for t, row in zip(ts, df.itertuples()):
        rec = {"ts": t.isoformat(timespec="milliseconds").replace("+00:00", "Z"), "seq": int(row.seq),
               "v": None if pd.isna(row.v) else round(float(row.v), 4), "i": None if pd.isna(row.i) else round(float(row.i), 5),
               "g": None if pd.isna(row.g) else round(float(row.g), 1), "t": None if pd.isna(row.t) else round(float(row.t), 4), "fw": FW}
        out.append(("telemetry", json.dumps(rec)))
    if inject_defects and len(out) > 20:
        rng = np.random.default_rng(seed)
        for k in sorted(rng.choice(len(out) - 2, 5, replace=False), reverse=True):
            out.insert(k + 1, out[k])                                   # QoS 1 redelivery: exact duplicate
        a = int(rng.integers(5, len(out) - 5))
        out[a], out[a + 3] = out[a + 3], out[a]                         # late message
        out.insert(int(rng.integers(1, len(out))), ("telemetry", "{not json"))
        bad = json.loads(out[2][1])
        bad.update(v=31.9, seq=bad["seq"] + 10_000_000)
        out.insert(3, ("telemetry", json.dumps(bad)))                   # out of physical range
    return out


def main(argv=None) -> int:
    import paho.mqtt.client as mqtt  # noqa: PLC0415

    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset", default="data/sim/sim_campaign_1hz_v1")
    ap.add_argument("--start", required=True, help="UTC start time inside the dataset")
    ap.add_argument("--minutes", type=float, default=10)
    ap.add_argument("--speed", type=float, default=60, help="messages per second (1 Hz data: 60 = one minute per second)")
    ap.add_argument("--keep-time", action="store_true", help="keep the original timestamps (default: shifted by whole days to the most recent past)")
    ap.add_argument("--inject-defects", action="store_true")
    ap.add_argument("--host", default=None)
    ap.add_argument("--port", type=int, default=None)
    ap.add_argument("--topic-root", default="pv/site1/panel1")
    args = ap.parse_args(argv)
    df, man = io.read_dataset(config.resolve(args.dataset))
    t0 = pd.Timestamp(args.start)
    t0 = t0.tz_localize("UTC") if t0.tz is None else t0.tz_convert("UTC")
    part = df[(df["timestamp"] >= t0) & (df["timestamp"] < t0 + pd.Timedelta(minutes=args.minutes))]
    if part.empty:
        raise SystemExit("no rows in that interval")
    msgs = messages(part, not args.keep_time, args.inject_defects)
    m = config.load("ingest")["mqtt"]
    cl = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="pvml-replay")
    cl.will_set(f"{args.topic_root}/status", "offline", qos=1, retain=True)
    cl.connect(args.host or m["host"], args.port or int(m["port"]), keepalive=30)
    cl.loop_start()
    cl.publish(f"{args.topic_root}/status", "online", qos=1, retain=True)
    print(f"replaying {len(msgs)} SIMULATED messages from {man['dataset_name']} ({part['label'].value_counts().to_dict()}) at {args.speed}/s")
    period = 1.0 / args.speed
    nxt = time.monotonic()
    infos = []
    for _kind, payload in msgs:
        infos.append(cl.publish(f"{args.topic_root}/telemetry", payload, qos=1))
        nxt += period
        time.sleep(max(0.0, nxt - time.monotonic()))
    for info in infos:
        info.wait_for_publish(timeout=10)
    cl.publish(f"{args.topic_root}/status", "offline", qos=1, retain=True).wait_for_publish(timeout=5)
    cl.loop_stop()
    cl.disconnect()
    print(f"done at {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
