"""Publish clearly identified synthetic PV telemetry for dashboard/ML demos.

Usage: python tools/irradiance_simulator.py
Uses the existing MQTT device account ``esp32-01`` and publishes once per second.
Stop with Ctrl+C. This never publishes as the physical sensor values.
"""
from __future__ import annotations

import json
import math
import os
import random
import time
from pathlib import Path

import paho.mqtt.client as mqtt

ROOT = Path(__file__).resolve().parents[1]


def env_value(key: str) -> str:
    for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        if line.startswith(key + "="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise RuntimeError(f"Missing {key} in project .env")


def account(device: str) -> tuple[str, str]:
    for item in env_value("MQTT_DEVICES").split(","):
        username, sep, password = item.strip().partition(":")
        if sep and username == device and password:
            return username, password
    raise RuntimeError(f"No MQTT account configured for {device}")


def main() -> None:
    device = "esp32-01"
    username, password = account(device)
    site = "site1"
    base = f"pv/{site}/{device}"
    host = os.getenv("PV_MQTT_HOST", "127.0.0.1")
    port = int(os.getenv("PV_MQTT_PORT", "1883"))
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"irradiance-sim-{os.getpid()}")
    client.username_pw_set(username, password)
    client.will_set(f"{base}/status", json.dumps({"online": False}), qos=1, retain=True)
    client.connect(host, port, keepalive=30)
    client.loop_start()
    client.publish(f"{base}/status", json.dumps({"online": True}), qos=1, retain=True).wait_for_publish(5)
    print(f"Synthetic irradiance demo publishing as {device} to {host}:{port}; Ctrl+C to stop.", flush=True)
    started = time.monotonic()
    seq = 0
    try:
        while True:
            elapsed = time.monotonic() - started
            # Bright varying simulated daylight meets the model's irradiance threshold.
            g = 650 + 120 * math.sin(elapsed / 18) + random.uniform(-12, 12)
            t = 23 + 1.5 * math.sin(elapsed / 90) + random.uniform(-0.15, 0.15)
            i = 0.5 * g / 1000 * (1 + random.uniform(-0.015, 0.015))
            v = 7.0 * (1 - 0.0033 * (t - 25)) + random.uniform(-0.025, 0.025)
            payload = {"ts": int(time.time()), "seq": seq, "v": round(v, 3), "i": round(i, 4),
                       "g": round(g, 1), "t": round(t, 2), "p": round(v * i, 4), "fw": "SIMULATED-irradiance-v1"}
            client.publish(f"{base}/telemetry", json.dumps(payload), qos=1).wait_for_publish(5)
            if seq % 10 == 0:
                print(json.dumps(payload), flush=True)
            seq += 1
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        client.publish(f"{base}/status", json.dumps({"online": False}), qos=1, retain=True).wait_for_publish(5)
        client.loop_stop()
        client.disconnect()
        print("Simulation stopped.", flush=True)


if __name__ == "__main__":
    main()
