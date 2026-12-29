"""Expected power of the healthy panel on its fixed load, learnt from normal data, and the residual detector."""
from __future__ import annotations

import numpy as np
import pandas as pd
from xgboost import XGBRegressor

from pvml.eval import guard, metrics, plots
from pvml.models import bundle, common


def run(w: pd.DataFrame, rcfg: dict, panel: dict, wcfg: dict, data: str, final: bool, tag: str, provenance: dict) -> dict:
    w = w[w["label"] != "unknown"]
    tr, va, te = (w[w["split"] == s].reset_index(drop=True) for s in ("train", "val", "test"))
    guard.check_sources(tr, te, data, rcfg.get("allow_sim_in_train", False))
    status = guard.status(te, final)
    feats, target = rcfg["features"], rcfg["target"]
    if {"v_mean", "i_mean", "p_mean", "v", "i", "p"} & set(feats):
        raise ValueError("regression features must not contain v, i or p (target leakage)")
    trn, van, ten = (x[x["is_abnormal"] == 0] for x in (tr, va, te))
    model = XGBRegressor(**rcfg["model"]["params"], random_state=rcfg["random_seed"], n_jobs=2, early_stopping_rounds=50)
    model.fit(trn[feats], trn[target], eval_set=[(van[feats], van[target])], verbose=False)
    pmax = panel["stc"]["p_max_w"]
    day, bands = rcfg["daytime_min_fraction_pmax"], rcfg["tolerance_bands"]
    a = float((trn[target] * trn["p_expected_mean"]).sum() / (trn["p_expected_mean"] ** 2).sum())
    preds_te = {"xgboost (g, t)": model.predict(ten[feats]), "physique fiche technique": ten["p_expected_mean"].to_numpy(),
                "physique recalée (a x P_attendue)": a * ten["p_expected_mean"].to_numpy()}
    name = common.artefact_name("regression", data, tag)
    model_dir, rep_dir = common.out_dirs(name, data)
    figs = rep_dir / "figures"
    ttl = f"[{data.upper()}] puissance attendue"
    res = {"task": "regression", "status": status, "data_source": data, "artefact": name, "features": feats, "target": target,
           "definition": "P attendue = puissance d'un panneau sain au point de fonctionnement réel sur la charge fixe (14 ohm)",
           "trained_on_windows": "normal only", "split_sizes_normal": {"train": len(trn), "val": len(van), "test": len(ten)},
           "best_iteration": int(model.best_iteration), "calibration_factor_a": round(a, 5), "provenance": provenance,
           "test_normal": {k: metrics.regression(ten[target], v, pmax, day, bands) for k, v in preds_te.items()}}

    # residual detector on ALL test windows (normal + faults): threshold from validation normal windows only
    dc = rcfg["residual_detector"]
    floor = dc["floor_fraction_pmax"] * pmax

    def rel_res(x):
        yhat = model.predict(x[feats])
        return (x[target].to_numpy() - yhat) / np.maximum(yhat, floor)

    r_val_normal = rel_res(van)
    thr = float(-np.quantile(r_val_normal, 1 - dc["quantile"]))
    r_te = rel_res(te)
    pred = (r_te < -thr).astype(int)
    y = te["is_abnormal"].to_numpy().astype(int)
    det = metrics.binary(y, pred, -r_te)
    det["per_label"] = metrics.per_label_detection(te["label"], pred)
    det["recall_vs_severity"] = metrics.recall_vs_severity(te["label"], te["severity"], pred)
    det["events"] = metrics.events(te, pred, int(wcfg["window_s"]))
    res["residual_detector"] = {"rule": f"anomalie si (P - P_attendue) / max(P_attendue, {floor:.3f} W) < -{thr:.4f}",
                                "threshold": round(thr, 5), "threshold_from": f"quantile {dc['quantile']} of validation normal windows", **det}
    plots.scatter_pred(ten[target].to_numpy(), preds_te["xgboost (g, t)"], f"{ttl} - test, fenêtres normales", figs / "pred_vs_measured.png", data)
    plots.residual_hist({lab: r_te[(te["label"] == lab).to_numpy()] for lab in ("normal", "dust", "shading", "short_circuit") if (te["label"] == lab).any()},
                        thr, f"{ttl} - résidus relatifs (test)", figs / "residuals.png", data)
    meta = bundle.save_bundle(model_dir / f"{name}.joblib", model, task="regression", features=feats, threshold=thr,
                              units={"g_mean": "W/m²", "t_mean": "°C", "output": "W (window mean)"}, data_source=data, data_status=status,
                              trained_on=provenance, extra={"target": target, "residual_floor_w": floor, "calibration_factor_a": a,
                                                            "definition": res["definition"]})
    res["bundle"] = {"path": f"models/{data}/{name}.joblib", "portable": meta.get("portable_model")}
    te.assign(rel_residual=r_te, pred_residual=pred)[["window_start", "session_id", "label", "severity", "p_mean", "rel_residual", "pred_residual"]] \
        .to_parquet(rep_dir / "test_predictions.parquet", index=False)
    common.write_json(rep_dir / "metrics.json", res)
    return res
