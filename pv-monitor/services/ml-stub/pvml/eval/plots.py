"""Figures. Every figure made from simulated data carries a visible 'DONNÉES SIMULÉES' banner."""
from __future__ import annotations

from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

SERIES = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#6250d6"]   # validated categorical order (dataviz reference)
INK, INK2, GRID = "#0b0b0b", "#52514e", "#e6e5e0"
LABEL_FR = {"normal": "normal", "dust": "poussière", "shading": "ombrage", "short_circuit": "court-circuit"}

plt.rcParams.update({"font.size": 9.5, "axes.edgecolor": INK2, "axes.labelcolor": INK, "xtick.color": INK2, "ytick.color": INK2,
                     "axes.spines.top": False, "axes.spines.right": False, "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.6,
                     "lines.linewidth": 1.6, "figure.dpi": 110, "savefig.bbox": "tight", "legend.frameon": False})


def banner(fig, data_source: str, y: float = 1.0) -> None:
    if data_source == "sim":
        fig.text(0.5, y, "DONNÉES SIMULÉES - pas des mesures réelles", ha="center", va="bottom", fontsize=9, color="#b42318", weight="bold")


def save(fig, path: Path, data_source: str, banner_y: float = 1.0) -> Path:
    banner(fig, data_source, banner_y)
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(path)
    plt.close(fig)
    return path


def confusion(cm: np.ndarray, labels: list[str], title: str, path: Path, data_source: str) -> Path:
    fig, ax = plt.subplots(figsize=(4.2 + 0.5 * len(labels), 3.6 + 0.4 * len(labels)))
    norm = cm / np.maximum(cm.sum(axis=1, keepdims=True), 1)
    ax.imshow(norm, cmap="Blues", vmin=0, vmax=1)
    ax.grid(False)
    for (r, c), v in np.ndenumerate(cm):
        ax.text(c, r, f"{v}\n{100 * norm[r, c]:.1f} %", ha="center", va="center", fontsize=8.5, color="white" if norm[r, c] > 0.6 else INK)
    names = [LABEL_FR.get(x, x) for x in labels]
    ax.set_xticks(range(len(labels)), names, rotation=20)
    ax.set_yticks(range(len(labels)), names)
    ax.set_xlabel("prédit")
    ax.set_ylabel("réel (étiquette)")
    ax.set_title(title, fontsize=10)
    return save(fig, path, data_source)


def pr_curve(curves: dict, points: dict, title: str, path: Path, data_source: str) -> Path:
    fig, ax = plt.subplots(figsize=(5.2, 4.0))
    for k, (name, (rec, prec)) in enumerate(curves.items()):
        ax.plot(rec, prec, color=SERIES[k], label=name)
    for k, (name, (rec, prec)) in enumerate(points.items()):
        ax.plot([rec], [prec], marker="o", markersize=8, color=SERIES[k], markeredgecolor="white", linestyle="none", label=name)
    ax.set_xlim(0, 1.01)
    ax.set_ylim(0, 1.01)
    ax.set_xlabel("rappel (anomalies détectées)")
    ax.set_ylabel("précision")
    ax.set_title(title, fontsize=10)
    ax.legend(loc="lower left", fontsize=8)
    return save(fig, path, data_source)


def recall_severity(rows: list[dict], title: str, path: Path, data_source: str) -> Path:
    labs = [x for x in ("dust", "shading", "short_circuit") if any(r["label"] == x for r in rows)]
    fig, axes = plt.subplots(1, len(labs), figsize=(3.6 * len(labs), 3.4), sharey=True, squeeze=False)
    for ax, lab, color in zip(axes[0], labs, SERIES):
        rr = [r for r in rows if r["label"] == lab]
        x = np.arange(len(rr))
        ax.bar(x, [r["detected_pct"] for r in rr], color=color, width=0.65)
        for xi, r in zip(x, rr):
            ax.text(xi, r["detected_pct"] + 2, f"{r['detected_pct']:.0f} %\nn={r['n_windows']}", ha="center", fontsize=7.5, color=INK2)
        ax.set_xticks(x, [r["severity_bin"] for r in rr], rotation=35, fontsize=7.5)
        ax.set_title(LABEL_FR[lab], fontsize=10)
        ax.set_ylim(0, 118)
        ax.set_xlabel("sévérité")
    axes[0][0].set_ylabel("fenêtres détectées (%)")
    fig.tight_layout()
    fig.suptitle(title, fontsize=10, y=1.0, va="bottom")
    return save(fig, path, data_source, banner_y=1.06)


def importance(names: list[str], values: np.ndarray, title: str, path: Path, data_source: str, top: int = 15) -> Path:
    order = np.argsort(values)[::-1][:top][::-1]
    fig, ax = plt.subplots(figsize=(5.2, 0.28 * len(order) + 1.2))
    ax.barh([names[i] for i in order], values[order], color=SERIES[0], height=0.6)
    ax.set_xlabel("importance (gain, normalisée)")
    ax.set_title(title, fontsize=10)
    ax.grid(axis="y", visible=False)
    return save(fig, path, data_source)


def scatter_pred(y, yhat, title: str, path: Path, data_source: str, unit: str = "W") -> Path:
    fig, ax = plt.subplots(figsize=(4.4, 4.2))
    ax.plot(y, yhat, ".", markersize=2, alpha=0.35, color=SERIES[0])
    lim = [0, max(np.nanmax(y), np.nanmax(yhat)) * 1.05]
    ax.plot(lim, lim, color=INK2, linewidth=1, linestyle="--")
    ax.set_xlabel(f"mesuré ({unit})")
    ax.set_ylabel(f"prédit ({unit})")
    ax.set_title(title, fontsize=10)
    return save(fig, path, data_source)


def residual_hist(groups: dict, threshold: float, title: str, path: Path, data_source: str) -> Path:
    fig, ax = plt.subplots(figsize=(5.6, 3.6))
    bins = np.linspace(-1.05, 0.3, 90)
    for k, (name, r) in enumerate(groups.items()):
        ax.hist(np.clip(r, -1.05, 0.3), bins=bins, density=True, histtype="step", linewidth=1.5, color=SERIES[k], label=LABEL_FR.get(name, name))
    ax.axvline(-threshold, color="#b42318", linewidth=1.2, linestyle="--", label=f"seuil -{threshold:.3f}")
    ax.set_xlabel("résidu relatif (P mesurée - P attendue) / P attendue")
    ax.set_ylabel("densité")
    ax.set_title(title, fontsize=10)
    ax.legend(fontsize=8)
    return save(fig, path, data_source)


def forecast_week(times, y, preds: dict, title: str, path: Path, data_source: str) -> Path:
    fig, ax = plt.subplots(figsize=(9.5, 3.4))
    ax.plot(times, y, color=INK, linewidth=1.2, label="mesuré")
    for k, (name, yy) in enumerate(preds.items()):
        ax.plot(times, yy, color=SERIES[k], linewidth=1.3, label=name, alpha=0.9)
    ax.set_ylabel("puissance moyenne horaire (W)")
    ax.set_title(title, fontsize=10)
    ax.legend(ncol=len(preds) + 1, fontsize=8, loc="upper left")
    fig.autofmt_xdate()
    return save(fig, path, data_source)


def skill_by_horizon(horizons, series: dict, title: str, path: Path, data_source: str, ylabel: str) -> Path:
    fig, ax = plt.subplots(figsize=(6.0, 3.6))
    x = np.arange(len(horizons))
    width = 0.8 / len(series)
    for k, (name, vals) in enumerate(series.items()):
        ax.bar(x + (k - (len(series) - 1) / 2) * width, vals, width=width * 0.92, color=SERIES[k], label=name)
    ax.set_xticks(x, [f"{h} h" for h in horizons])
    ax.set_xlabel("horizon")
    ax.set_ylabel(ylabel)
    ax.set_title(title, fontsize=10)
    ax.legend(fontsize=8)
    return save(fig, path, data_source)
