"""Direct multi-horizon forecasting of the hourly mean power (1, 3, 6, 12, 24 h), with three baselines."""
from __future__ import annotations

import numpy as np
import pandas as pd
from xgboost import XGBRegressor

from pvml.eval import guard, metrics, plots
from pvml.features import forecasting
from pvml.models import bundle, common

BASELINES = {"persistance": "base_persistence", "saisonnière 24 h": "base_seasonal", "persistance de l'indice de ciel clair": "base_smart"}


def run(long: pd.DataFrame, fcfg: dict, panel: dict, data: str, final: bool, tag: str, provenance: dict) -> dict:
    feats = forecasting.feature_columns(fcfg)
    pmax = panel["stc"]["p_max_w"]
    day_thr = fcfg["daytime_min_fraction_pmax"] * pmax
    tr_all, te_all = long[long["split"] == "train"], long[long["split"] == "test"]
    guard.check_sources(tr_all, te_all, data, fcfg.get("allow_sim_in_train", False))
    status = guard.status(te_all, final)
    name = common.artefact_name("forecasting", data, tag)
    model_dir, rep_dir = common.out_dirs(name, data)
    figs = rep_dir / "figures"
    ttl = f"[{data.upper()}] prévision"
    models, per_h, preds_out = {}, {}, []
    for hz in fcfg["horizons_h"]:
        d = long[(long["horizon_h"] == hz) & long["y"].notna()]
        tr, va, te = (d[d["split"] == s] for s in ("train", "val", "test"))
        m = XGBRegressor(**fcfg["model"]["params"], random_state=fcfg["random_seed"], n_jobs=2, early_stopping_rounds=50)
        m.fit(tr[feats], tr["y"], eval_set=[(va[feats], va["y"])], verbose=False)
        yhat = np.clip(m.predict(te[feats]), 0, 1.1 * pmax)
        yhat[te["p_cs_target"].to_numpy() <= 0] = 0.0
        daymask = te["p_cs_target"].to_numpy() >= day_thr
        block = {"model": metrics.forecast(te["y"], yhat, pmax, daymask), "best_iteration": int(m.best_iteration),
                 "train_rows": len(tr), "val_rows": len(va), "test_rows": len(te)}
        for bname, col in BASELINES.items():
            block[bname] = metrics.forecast(te["y"], te[col].to_numpy(), pmax, daymask)
        rm = block["model"]["rmse_daytime_w"]
        block["skill_vs_baselines_daytime_rmse"] = {b: round(1 - rm / block[b]["rmse_daytime_w"], 4) for b in BASELINES}
        per_h[f"{hz}h"] = block
        models[hz] = m
        preds_out.append(te[["issue_time", "target_time", "horizon_h", "y", *BASELINES.values()]].assign(yhat=yhat))
    preds = pd.concat(preds_out, ignore_index=True)
    res = {"task": "forecasting", "status": status, "data_source": data, "artefact": name, "features": feats,
           "target": "puissance moyenne horaire (W) = énergie de l'heure (Wh)", "strategy": "directe, un modèle par horizon",
           "split": {s: [str(long.loc[long["split"] == s, "issue_time"].min()), str(long.loc[long["split"] == s, "issue_time"].max())] for s in ("train", "val", "test")},
           "gap_hours": fcfg["split"]["gap_hours"], "per_horizon": per_h, "provenance": provenance}
    hz_list = fcfg["horizons_h"]
    plots.skill_by_horizon(hz_list, {"modèle": [per_h[f"{h}h"]["model"]["rmse_daytime_w"] for h in hz_list],
                                     **{b: [per_h[f"{h}h"][b]["rmse_daytime_w"] for h in hz_list] for b in BASELINES}},
                           f"{ttl} - RMSE de jour (test)", figs / "rmse_by_horizon.png", data, "RMSE de jour (W)")
    for hz in (1, 24):
        if hz in hz_list:
            p = preds[preds["horizon_h"] == hz].sort_values("target_time")
            wk = p[p["target_time"] < p["target_time"].min() + pd.Timedelta(days=7)]
            plots.forecast_week(wk["target_time"], wk["y"], {"modèle": wk["yhat"], "persistance ciel clair": wk["base_smart"]},
                                f"{ttl} à {hz} h - première semaine du test", figs / f"forecast_week_h{hz}.png", data)
    meta = bundle.save_bundle(model_dir / f"{name}.joblib", models, task="forecasting", features=feats, units={"output": "W (hourly mean)"},
                              data_source=data, data_status=status, trained_on=provenance, extra={"horizons_h": hz_list, "lags_h": fcfg["lags_h"]})
    for hz, m in models.items():
        m.save_model(model_dir / f"{name}_h{hz}.xgb.json")
    res["bundle"] = {"path": f"models/{data}/{name}.joblib", "portable": [f"{name}_h{h}.xgb.json" for h in hz_list]}
    preds.to_parquet(rep_dir / "test_predictions.parquet", index=False)
    common.write_json(rep_dir / "metrics.json", res)
    return res
