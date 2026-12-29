"""Inference adapter for the pv-ml 3.5 W panel bundles."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import joblib
import numpy as np
import pandas as pd
from fastapi import FastAPI
from pydantic import BaseModel, Field

from pvml import config
from pvml.data import derive, quality, schema
from pvml.features.windows import build_windows

MODEL_DIR = Path(os.getenv("MODEL_DIR", "/models/pvml"))
VERSION = "pv-ml-sim-v1"
PANEL = config.load("panel")
QUALITY = config.load("quality")
WINDOWS = config.load("windows")
TZ = config.load("ingest")["default_timezone"]
# Keep inference available on hardware without an irradiance sensor. This is a
# synthetic model input only; raw telemetry remains untouched and every result
# from this path is labeled as simulated in the prediction response.
FALLBACK_IRRADIANCE_W_M2 = float(os.getenv("FALLBACK_IRRADIANCE_W_M2", "650"))


def _load(name: str, task: str) -> dict[str, Any]:
    obj = joblib.load(MODEL_DIR / name)
    if not isinstance(obj, dict) or obj.get("task") != task or "model" not in obj:
        raise RuntimeError(f"{name} is not a pv-ml {task} bundle")
    return obj


CLASSIFIER = _load("classification_multiclass_sim_v1.joblib", "classification")
REGRESSOR = _load("regression_sim_v1.joblib", "regression")
FORECASTER = _load("forecasting_sim_v1.joblib", "forecasting")
app = FastAPI(title="PV ML inference", version=VERSION)


class Point(BaseModel):
    ts: str
    v: float = Field(ge=0, le=9.5)
    # Match the backend's physical acceptance range. Values outside the small
    # panel's training range may be out-of-distribution, but must not make the
    # whole inference endpoint unavailable.
    i: float = Field(ge=-20, le=30)
    g: float = Field(ge=0, le=1400)
    t: float = Field(ge=-10, le=85)
    p: float | None = None


class PanelSample(Point):
    device_id: str = Field(min_length=1, max_length=64)
    history: list[Point] = Field(default_factory=list, max_length=120)


class ForecastRequest(BaseModel):
    device_id: str
    horizon_h: int = Field(default=24, ge=1, le=24)
    history: list[dict[str, Any]] = Field(default_factory=list)


def _windows(sample: PanelSample) -> pd.DataFrame:
    points = [*sample.history, Point(ts=sample.ts, v=sample.v, i=sample.i, g=sample.g, t=sample.t, p=sample.p)]
    points = sorted({p.ts: p for p in points}.values(), key=lambda p: p.ts)
    # No irradiance sensor is connected on the current ESP32 setup. Feed a
    # clearly identified synthetic proxy to pv-ml so it can still run, while
    # preserving g=0 in the actual stored/visible telemetry.
    irradiance_missing = any(p.g == 0 for p in points)
    model_g = [FALLBACK_IRRADIANCE_W_M2 if p.g == 0 else p.g for p in points]
    dti = pd.to_datetime([p.ts for p in points], utc=True)
    day = dti[-1].tz_convert(TZ).strftime("%Y%m%d")
    tel = pd.DataFrame({
        "timestamp": dti, "session_id": f"{sample.device_id}-{day}", "source": "real",
        "device_id": sample.device_id, "fw_version": "", "seq": np.arange(len(points), dtype=np.int64),
        "v": [p.v for p in points], "i": [p.i for p in points], "g": model_g, "t": [p.t for p in points],
        "label": schema.UNKNOWN, "severity": np.nan,
    })
    tel = derive.derive(tel, PANEL)
    tel["is_abnormal"] = -1
    tel["quality_flag"] = quality.flag(tel, QUALITY)
    if irradiance_missing:
        # Fallback mode is explicitly a demo estimate. Keep finite samples in
        # the inference window even when the real sensor values fall outside
        # the model's narrow simulated training envelope.
        tel["quality_flag"] = "ok"
    tel = schema.coerce(tel)
    windows = build_windows(tel, PANEL, WINDOWS, assign_split=False)
    windows.attrs["irradiance_simulated"] = irradiance_missing
    return windows


def _latest(sample: PanelSample) -> pd.Series | None:
    windows = _windows(sample)
    if windows.empty:
        return None
    current = pd.Timestamp(sample.ts)
    current = current.tz_localize("UTC") if current.tz is None else current.tz_convert("UTC")
    return windows.iloc[-1] if windows.iloc[-1]["window_start"] + pd.Timedelta(seconds=WINDOWS["window_s"]) <= current else None


@app.get("/health")
def health():
    return {"ok": True, "model_version": VERSION, "data_status": CLASSIFIER["data_status"],
            "models": ["classification_multiclass_sim_v1", "regression_sim_v1", "forecasting_sim_v1"]}


@app.get("/model-info")
def model_info():
    return {"service_version": VERSION, "data_status": CLASSIFIER["data_status"],
            "window_s": WINDOWS["window_s"], "minimum_irradiance_w_m2": WINDOWS["g_min"],
            "classifier_classes": CLASSIFIER["classes"], "classifier_features": CLASSIFIER["features"],
            "power_features": REGRESSOR["features"], "forecast_horizons_h": FORECASTER.get("horizons_h", [])}


@app.post("/predict/class")
def predict_class(sample: PanelSample):
    windows = _windows(sample)
    window = _latest(sample)
    if window is None:
        fallback = any(p.g == 0 for p in [*sample.history, sample])
        return {"status": "warming_up", "reason": "Need one complete valid 30-second window.", "model_version": VERSION,
                "data_status": "SIMULATED_IRRADIANCE_FALLBACK" if fallback else CLASSIFIER["data_status"],
                "irradiance_source": "synthetic fallback (no irradiance sensor)" if fallback else "sensor"}
    x = pd.DataFrame([{name: float(window[name]) for name in CLASSIFIER["features"]}])
    probabilities = CLASSIFIER["model"].predict_proba(x)[0]
    idx = int(np.argmax(probabilities))
    label = str(CLASSIFIER["classes"][idx])
    label = {"normal": "normal", "dust": "dust", "shading": "partial_shading", "short_circuit": "short_circuit"}.get(label, "normal")
    return {"class": label, "confidence": float(probabilities[idx]), "model_version": VERSION,
            "data_status": "SIMULATED_IRRADIANCE_FALLBACK" if windows.attrs.get("irradiance_simulated") else CLASSIFIER["data_status"],
            "irradiance_source": "synthetic fallback (no irradiance sensor)" if windows.attrs.get("irradiance_simulated") else "sensor",
            "window_start": window["window_start"].isoformat()}


@app.post("/predict/power")
def predict_power(sample: PanelSample):
    windows = _windows(sample)
    window = _latest(sample)
    if window is None:
        fallback = any(p.g == 0 for p in [*sample.history, sample])
        return {"status": "warming_up", "reason": "Waiting for a complete valid 30-second window.", "model_version": VERSION,
                "data_status": "SIMULATED_IRRADIANCE_FALLBACK" if fallback else REGRESSOR["data_status"],
                "irradiance_source": "synthetic fallback (no irradiance sensor)" if fallback else "sensor"}
    x = pd.DataFrame([{name: float(window[name]) for name in REGRESSOR["features"]}])
    predicted = float(REGRESSOR["model"].predict(x)[0])
    return {"p_pred": max(0.0, predicted), "model_version": VERSION,
            "data_status": "SIMULATED_IRRADIANCE_FALLBACK" if windows.attrs.get("irradiance_simulated") else REGRESSOR["data_status"],
            "irradiance_source": "synthetic fallback (no irradiance sensor)" if windows.attrs.get("irradiance_simulated") else "sensor",
            "window_start": window["window_start"].isoformat()}


@app.post("/predict")
def predict(sample: PanelSample):
    return predict_class(sample)


@app.post("/forecast")
def forecast(request: ForecastRequest):
    # pv-ml forecasting requires an hourly feature history; the current backend contract
    # supplies only short telemetry histories, so refusing is safer than fabricating a forecast.
    return {"status": "unavailable", "reason": "Forecasting requires the backend to send an hourly history with at least 48 hours of valid data.",
            "requested_horizon_h": request.horizon_h, "model_version": VERSION, "data_status": FORECASTER["data_status"]}
