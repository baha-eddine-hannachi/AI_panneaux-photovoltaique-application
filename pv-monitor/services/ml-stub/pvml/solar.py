"""Sun-dependent quantities computable in advance from the timestamp and the location (no measurement)."""
from __future__ import annotations

import numpy as np
import pandas as pd
import pvlib

from pvml import physics


def clear_sky_poa(times: pd.DatetimeIndex, panel: dict) -> np.ndarray:
    """Clear-sky plane-of-array irradiance (W/m²) at the given UTC times."""
    inst = panel["installation"]
    times = pd.DatetimeIndex(times)
    if times.tz is None:
        raise ValueError("times must be timezone-aware")
    loc = pvlib.location.Location(inst["latitude"], inst["longitude"], tz="UTC", altitude=inst.get("altitude_m", 10))
    sp = loc.get_solarposition(times)
    cs = loc.get_clearsky(times, model="simplified_solis", solar_position=sp)
    poa = pvlib.irradiance.get_total_irradiance(inst["tilt_deg"], inst["azimuth_deg"], sp["apparent_zenith"], sp["azimuth"],
                                                cs["dni"], cs["ghi"], cs["dhi"], albedo=inst["albedo"], model="isotropic")["poa_global"]
    return np.clip(np.nan_to_num(np.asarray(poa, dtype=float)), 0.0, None)


def angle_of_incidence(times: pd.DatetimeIndex, panel: dict) -> np.ndarray:
    """Angle between the sun and the panel normal (degrees), from timestamp and location only."""
    inst = panel["installation"]
    sp = pvlib.solarposition.get_solarposition(pd.DatetimeIndex(times), inst["latitude"], inst["longitude"])
    return np.asarray(pvlib.irradiance.aoi(inst["tilt_deg"], inst["azimuth_deg"], sp["apparent_zenith"], sp["azimuth"]), dtype=float)


def clear_sky_power_hourly(hours: pd.DatetimeIndex, panel: dict, step_min: int = 5) -> np.ndarray:
    """Mean clear-sky power (W) of the healthy panel over each hour starting at `hours` (deterministic, known ahead)."""
    hours = pd.DatetimeIndex(hours)
    fine = pd.date_range(hours.min(), hours.max() + pd.Timedelta(minutes=60 - step_min), freq=f"{step_min}min")
    poa = clear_sky_poa(fine, panel)
    t_cell = 20.0 + 0.03 * poa          # rough clear-day cell temperature: a reference, not a measurement
    p = physics.p_expected(physics.fit_sdm(panel), poa, t_cell, panel["load"]["r_load_ohm"])
    s = pd.Series(p, index=fine).resample("1h").mean()
    return s.reindex(hours).to_numpy()
