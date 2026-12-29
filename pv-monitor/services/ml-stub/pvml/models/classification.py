"""Fault classification: binary normal/abnormal (default) or multiclass, chosen by configs/classification.yaml."""
from __future__ import annotations

import numpy as np
import pandas as pd
from sklearn.metrics import classification_report, confusion_matrix, f1_score, precision_recall_curve
from sklearn.utils.class_weight import compute_sample_weight
from xgboost import XGBClassifier

from pvml.data import schema
from pvml.eval import guard, metrics, plots
from pvml.models import bundle, common


def _targets(w: pd.DataFrame, mode: str) -> tuple[np.ndarray, list[str]]:
    if mode == "binary":
        return w["is_abnormal"].to_numpy().astype(int), ["normal", "abnormal"]
    classes = list(schema.LABELS)
    return w["label"].astype(str).map({c: k for k, c in enumerate(classes)}).to_numpy().astype(int), classes


def _detection_block(te: pd.DataFrame, pred_abn: np.ndarray, score, window_s: int) -> dict:
    y = te["is_abnormal"].to_numpy().astype(int)
    out = metrics.binary(y, pred_abn, score)
    out["per_label"] = metrics.per_label_detection(te["label"], pred_abn)
    out["recall_vs_severity"] = metrics.recall_vs_severity(te["label"], te["severity"], pred_abn)
    out["events"] = metrics.events(te, pred_abn, window_s)
    sess = te["session_id"].astype(str).to_numpy()

    def rec(idx):
        yy, pp = y[idx], pred_abn[idx]
        return pp[yy == 1].mean() if (yy == 1).any() else None

    def prec(idx):
        pp, yy = pred_abn[idx], y[idx]
        return yy[pp == 1].mean() if (pp == 1).any() else None

    def far(idx):
        yy, pp = y[idx], pred_abn[idx]
        return pp[yy == 0].mean() if (yy == 0).any() else None

    out["ci95_by_session"] = {"recall": metrics.bootstrap_by_group(sess, rec), "precision": metrics.bootstrap_by_group(sess, prec),
                              "false_alarm_rate": metrics.bootstrap_by_group(sess, far)}
    sky = pd.cut(te["csi"], [0, 0.4, 0.8, 10], labels=["couvert (csi<0.4)", "variable (0.4-0.8)", "clair (csi>=0.8)"])
    out["by_sky"] = {str(k): metrics.binary(y[(sky == k).to_numpy()], pred_abn[(sky == k).to_numpy()]) | {}
                     for k in sky.cat.categories if (sky == k).any()}
    for v in out["by_sky"].values():
        for key in ("tp", "fp", "tn", "fn", "f2", "accuracy"):
            v.pop(key, None)
    return out


def run(w: pd.DataFrame, ccfg: dict, wcfg: dict, data: str, final: bool, tag: str, provenance: dict) -> dict:
    mode = ccfg["mode"]
    w = w[w["label"] != schema.UNKNOWN]
    tr, va, te = (w[w["split"] == s].reset_index(drop=True) for s in ("train", "val", "test"))
    guard.check_sources(tr, te, data, ccfg.get("allow_sim_in_train", False))
    status = guard.status(te, final)
    feats = ccfg["features"]
    ytr, classes = _targets(tr, mode)
    yva, _ = _targets(va, mode)
    yte, _ = _targets(te, mode)
    missing = sorted(set(range(len(classes))) - set(np.unique(ytr)))
    if missing:
        raise ValueError(f"classes absent from training data: {[classes[k] for k in missing]}")
    params = dict(ccfg["model"]["params"], random_state=ccfg["random_seed"], n_jobs=2)
    if mode == "multiclass":
        params.update(objective="multi:softprob", num_class=len(classes), eval_metric="mlogloss")
    else:
        params.update(objective="binary:logistic", eval_metric="aucpr")
    model = XGBClassifier(**params)
    model.fit(tr[feats], ytr, sample_weight=compute_sample_weight(ccfg["class_weight"], ytr))

    name = common.artefact_name("classification", data, tag, mode)
    model_dir, rep_dir = common.out_dirs(name, data)
    figs = rep_dir / "figures"
    ttl = f"[{data.upper()}] classification {mode}"
    res = {"task": "classification", "mode": mode, "status": status, "data_source": data, "artefact": name, "features": feats,
           "split_sizes": {"train": len(tr), "val": len(va), "test": len(te)}, "test_sessions": int(te["session_id"].nunique()),
           "class_balance_train": tr["label"].value_counts().to_dict(), "class_balance_test": te["label"].value_counts().to_dict(),
           "provenance": provenance}
    window_s = int(wcfg["window_s"])
    threshold = None
    if mode == "binary":
        s_va = model.predict_proba(va[feats])[:, 1]
        s_te = model.predict_proba(te[feats])[:, 1]
        th = ccfg["threshold"]
        threshold, tinfo = metrics.tune_threshold(yva, s_va, th["strategy"], th["beta"], th["target_recall"])
        pred = (s_te >= threshold).astype(int)
        res["threshold"] = {"value": round(threshold, 6), "tuned_on": "validation", **tinfo}
        res["model"] = _detection_block(te, pred, s_te, window_s)
        # transparent baseline: one threshold on pr_mean, tuned on validation the same way
        r_va = 1.0 - va[ccfg["baseline_rule"]["feature"]].fillna(1.0).to_numpy()
        r_te = 1.0 - te[ccfg["baseline_rule"]["feature"]].fillna(1.0).to_numpy()
        r_thr, _ = metrics.tune_threshold(yva, r_va, th["strategy"], th["beta"], th["target_recall"])
        r_pred = (r_te >= r_thr).astype(int)
        res["baseline_pr_threshold"] = {"rule": f"abnormal if pr_mean < {1 - r_thr:.4f}", **_detection_block(te, r_pred, r_te, window_s)}
        cm = confusion_matrix(yte, pred, labels=[0, 1])
        prec_m, rec_m, _ = precision_recall_curve(yte, s_te)
        prec_r, rec_r, _ = precision_recall_curve(yte, r_te)
        plots.pr_curve({"modèle XGBoost": (rec_m, prec_m), "règle PR seule": (rec_r, prec_r)},
                       {"seuil choisi (modèle)": (res["model"]["recall"], res["model"]["precision"]),
                        "seuil choisi (règle)": (res["baseline_pr_threshold"]["recall"], res["baseline_pr_threshold"]["precision"])},
                       f"{ttl} - courbe précision-rappel (test)", figs / "pr_curve.png", data)
        plots.recall_severity(res["model"]["recall_vs_severity"], f"{ttl} - détection selon la sévérité (test)", figs / "recall_vs_severity.png", data)
        plots.confusion(cm, ["normal", "anormal"], f"{ttl} (test, seuil {threshold:.3f})", figs / "confusion_matrix.png", data)
        test_out = te[["window_start", "session_id", "label", "severity", "is_abnormal"]].assign(score=s_te, pred=pred, pred_rule=r_pred)
    else:
        proba_te = model.predict_proba(te[feats])
        pred = proba_te.argmax(axis=1)
        rep = classification_report(yte, pred, labels=list(range(len(classes))), target_names=classes, output_dict=True, zero_division=0)
        res["model"] = {"macro_f1": round(f1_score(yte, pred, average="macro"), 4), "accuracy": round(float((pred == yte).mean()), 4),
                        "per_class": {c: {k: round(v, 4) for k, v in rep[c].items()} for c in classes},
                        "confusion_matrix": confusion_matrix(yte, pred, labels=list(range(len(classes)))).tolist(), "classes": classes}
        pred_abn = (pred != 0).astype(int)
        res["model"]["as_detector"] = _detection_block(te, pred_abn, 1.0 - proba_te[:, 0], window_s)
        plots.confusion(np.array(res["model"]["confusion_matrix"]), classes, f"{ttl} (test)", figs / "confusion_matrix.png", data)
        test_out = te[["window_start", "session_id", "label", "severity", "is_abnormal"]].assign(pred=np.array(classes)[pred])
    gain = model.get_booster().get_score(importance_type="gain")
    imp = np.array([gain.get(f, 0.0) for f in feats])
    imp = imp / imp.sum() if imp.sum() else imp
    res["feature_importance_gain"] = dict(sorted(zip(feats, np.round(imp, 4).tolist()), key=lambda kv: -kv[1]))
    plots.importance(feats, imp, f"{ttl} - importance des variables", figs / "feature_importance.png", data)
    meta = bundle.save_bundle(model_dir / f"{name}.joblib", model, task="classification", features=feats, classes=classes,
                              threshold=threshold, units={"g_mean": "W/m²", "t_mean": "°C", "window_s": window_s},
                              data_source=data, data_status=status, trained_on=provenance,
                              extra={"mode": mode, "window_config": wcfg, "positive_class": "abnormal" if mode == "binary" else None})
    res["bundle"] = {"path": f"models/{data}/{name}.joblib", "portable": meta.get("portable_model")}
    test_out.to_parquet(rep_dir / "test_predictions.parquet", index=False)
    common.write_json(rep_dir / "metrics.json", res)
    return res
