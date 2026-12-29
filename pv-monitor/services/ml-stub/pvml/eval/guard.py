"""Never present simulated results as real (working rule of the project)."""
from __future__ import annotations

import pandas as pd

PROVISIONAL = "PROVISOIRE - DONNÉES SIMULÉES UNIQUEMENT (pas des mesures réelles)"
FINAL = "FINAL - jeu de test réel tenu à l'écart"
NOT_FINAL_REAL = "RÉEL - non final (relancer avec --final pour le rapport final)"


class FinalMetricsRefused(RuntimeError):
    pass


def check_sources(train: pd.DataFrame, test: pd.DataFrame, data: str, allow_sim_in_train: bool = False) -> None:
    """Real runs: test must be real only; sim rows in training only when explicitly allowed (never silently)."""
    if data != "real":
        return
    bad_test = test["source"].astype(str) != "real"
    if bad_test.any():
        raise FinalMetricsRefused(f"test set of a real run contains {int(bad_test.sum())} non-real rows")
    sim_train = train["source"].astype(str) == "sim"
    if sim_train.any() and not allow_sim_in_train:
        raise FinalMetricsRefused(f"training set contains {int(sim_train.sum())} sim rows; set allow_sim_in_train explicitly")


def status(test: pd.DataFrame, final_requested: bool) -> str:
    sources = set(test["source"].astype(str))
    if final_requested:
        if sources != {"real"}:
            n_sim = int((test["source"].astype(str) != "real").sum())
            raise FinalMetricsRefused(f"refusing to report final metrics: the test set contains {n_sim} non-real rows (sources {sorted(sources)})")
        return FINAL
    return PROVISIONAL if "sim" in sources else NOT_FINAL_REAL
