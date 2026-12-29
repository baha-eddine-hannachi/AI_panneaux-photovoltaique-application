"""Derived columns computed the same way for simulated and real data: p, p_expected, pr."""
from __future__ import annotations

import numpy as np
import pandas as pd

from pvml import physics


def derive(df: pd.DataFrame, panel: dict) -> pd.DataFrame:
    """Add p = v*i, p_expected (healthy panel at the fixed-load operating point) and pr."""
    sdm = physics.fit_sdm(panel)
    d = panel["derived"]
    g = df["g"].to_numpy(dtype=float)
    t = df["t"].to_numpy(dtype=float)
    ok = np.isfinite(g) & np.isfinite(t)
    g_c = np.clip(np.where(ok, g, 0.0), 0.0, 1500.0)        # clip only for the computation; flags keep the raw value
    t_cell = np.clip(np.where(ok, t, 25.0), -40.0, 100.0) + d["t_cell_delta_c"] * g_c / 1000.0
    p_exp = physics.p_expected(sdm, g_c, t_cell, panel["load"]["r_load_ohm"])
    p_exp = np.where(ok, p_exp, np.nan)
    out = df.copy()
    out["p"] = out["v"].to_numpy(dtype=float) * out["i"].to_numpy(dtype=float)
    out["p_expected"] = p_exp
    with np.errstate(divide="ignore", invalid="ignore"):
        out["pr"] = np.where(p_exp >= d["pr_min_expected_w"], out["p"].to_numpy() / p_exp, np.nan)
    return out


def expected_operating_point(panel: dict, g, t):
    """Healthy (datasheet) v and i on the load: used to normalise features (v_rel, i_rel)."""
    sdm = physics.fit_sdm(panel)
    g = np.clip(np.nan_to_num(np.asarray(g, dtype=float)), 0.0, 1500.0)
    t_cell = np.clip(np.nan_to_num(np.asarray(t, dtype=float), nan=25.0), -40.0, 100.0) + panel["derived"]["t_cell_delta_c"] * g / 1000.0
    return physics.operating_point(sdm, g, t_cell, panel["load"]["r_load_ohm"])
