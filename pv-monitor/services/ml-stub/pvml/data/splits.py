"""Leakage-safe splits: whole sessions (chronological, with gap sessions) and time blocks with a gap."""
from __future__ import annotations

import numpy as np
import pandas as pd


def split_sessions(session_start: pd.Series, val_frac: float, test_frac: float, gap_sessions: int = 1) -> dict[str, str]:
    """Map session_id -> train | val | test | gap. Sessions are ordered by start time; the last ones are test."""
    order = session_start.sort_values().index.tolist()
    n = len(order)
    n_test = max(1, int(round(test_frac * n)))
    n_val = max(1, int(round(val_frac * n)))
    if n - n_test - n_val - 2 * gap_sessions < 1:
        raise ValueError(f"not enough sessions ({n}) for val={n_val}, test={n_test}, gap={gap_sessions}")
    labels = ["train"] * (n - n_test - n_val - 2 * gap_sessions) + ["gap"] * gap_sessions + ["val"] * n_val + ["gap"] * gap_sessions + ["test"] * n_test
    return dict(zip(map(str, order), labels))


def split_time(times: pd.Series, val_frac: float, test_frac: float, gap: pd.Timedelta) -> np.ndarray:
    """train | val | test | gap by time block; rows within `gap` after each boundary are discarded."""
    t = pd.to_datetime(times)
    t0, t1 = t.min(), t.max()
    span = t1 - t0
    b_test = t1 - span * test_frac
    b_val = b_test - span * val_frac
    out = np.full(len(t), "train", dtype=object)
    out[(t >= b_val - gap).to_numpy()] = "gap"
    out[(t >= b_val).to_numpy()] = "val"
    out[(t >= b_test - gap).to_numpy() & (t < b_test).to_numpy()] = "gap"
    out[(t >= b_test).to_numpy()] = "test"
    return out
