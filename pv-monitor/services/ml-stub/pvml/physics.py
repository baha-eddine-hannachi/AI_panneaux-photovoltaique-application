"""Single-diode model of the panel and its operating point on a fixed resistive load.

Definition used everywhere (audit problem 4): the panel drives a fixed load R, so it is NOT at its maximum
power point except near STC. The expected power `p_expected` is the power at the *actual operating point*
(intersection of the I-V curve with I = V / R) of a healthy panel at the measured irradiance and temperature.
PR = p / p_expected is therefore ~1 in normal operation. `p_mpp` (what an MPPT would extract) is informative only.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, replace
from functools import lru_cache

import numpy as np
import pvlib
from scipy.optimize import least_squares
from scipy.special import lambertw

K_B, Q_E = 1.380649e-23, 1.602176634e-19
T_REF_K = 298.15


@dataclass(frozen=True)
class SdmParams:
    """Reference single-diode parameters (De Soto form) fitted on the datasheet."""
    i_l_ref: float
    i_o_ref: float
    r_s: float
    r_sh_ref: float
    a_ref: float          # modified ideality factor n * Ns * Vt (V)
    alpha_sc: float       # A/°C
    eg_ref: float
    degdt: float
    ideality_n: float
    fit_max_residual: float

    def as_dict(self) -> dict:
        return asdict(self)


def fit_sdm(panel: dict) -> SdmParams:
    """Fit (I_L, I_0, R_s, a) on Isc, Voc, (Vmp, Imp) and dP/dV = 0 at the MPP, with R_sh fixed by config."""
    stc, sd = panel["stc"], panel["single_diode"]
    return _fit_cached(stc["v_mp_v"], stc["i_mp_a"], stc["v_oc_v"], stc["i_sc_a"], panel["cells_in_series"], sd["r_sh_ref_ohm"],
                       panel["temperature_coefficients"]["alpha_isc_pct_per_c"], sd["eg_ref_ev"], sd["degdt_per_c"])


@lru_cache(maxsize=8)
def _fit_cached(vmp, imp, voc, isc, ns, rsh, alpha_pct, eg_ref, degdt) -> SdmParams:
    vt = K_B * T_REF_K / Q_E

    def residuals(x):
        il, log_i0, rs, a = x
        i0 = np.exp(log_i0)
        diode = lambda v, i: i0 * (np.exp((v + i * rs) / a) - 1.0)
        g = i0 / a * np.exp((vmp + imp * rs) / a) + 1.0 / rsh
        return [il - diode(0.0, isc) - isc * rs / rsh - isc,
                il - diode(voc, 0.0) - voc / rsh,
                il - diode(vmp, imp) - (vmp + imp * rs) / rsh - imp,
                -g / (1.0 + rs * g) + imp / vmp]

    a0 = 1.3 * ns * vt
    sol = least_squares(residuals, [isc, np.log(isc / np.exp(voc / a0)), 0.5, a0],
                        bounds=([0.5 * isc, -80.0, 0.0, 0.1 * a0], [2.0 * isc, -2.0, 10.0, 5.0 * a0]), xtol=1e-14, ftol=1e-14)
    il, log_i0, rs, a = (float(v) for v in sol.x)
    res = float(np.abs(sol.fun).max())
    if res > 1e-6:
        raise RuntimeError(f"single-diode fit did not converge (max residual {res:.2e}); check configs/panel.yaml")
    return SdmParams(il, float(np.exp(log_i0)), rs, float(rsh), a, alpha_pct / 100.0 * isc, eg_ref, degdt, a / (ns * vt), res)


def params_at(sdm: SdmParams, g_eff, t_cell):
    """Single-diode parameters at effective irradiance g_eff (W/m²) and cell temperature t_cell (°C)."""
    g = np.clip(np.asarray(g_eff, dtype=float), 0.0, None)
    return pvlib.pvsystem.calcparams_desoto(np.maximum(g, 1e-3), np.asarray(t_cell, dtype=float), sdm.alpha_sc, sdm.a_ref, sdm.i_l_ref, sdm.i_o_ref,
                                            sdm.r_sh_ref, sdm.r_s, EgRef=sdm.eg_ref, dEgdT=sdm.degdt)


def with_deviation(sdm: SdmParams, i_l_factor: float = 1.0, r_s_extra: float = 0.0) -> SdmParams:
    """Copy of the datasheet parameters with a hidden deviation (used by the simulator for the 'true' panel)."""
    return replace(sdm, i_l_ref=sdm.i_l_ref * i_l_factor, r_s=sdm.r_s + r_s_extra)


def operating_point(sdm: SdmParams, g_eff, t_cell, r_load, il_scale=1.0):
    """Current and voltage on a resistive load, solved in closed form with the Lambert W function.

    With V = I * R and Rt = R + Rs:  c * I + I0 * exp(k * I) = IL + I0,  c = 1 + Rt / Rsh,  k = Rt / a.
    `il_scale` < 1 reduces the photocurrent of the string (used for partial shading without bypass diode).
    """
    il, i0, rs, rsh, a = params_at(sdm, g_eff, t_cell)
    il = il * np.asarray(il_scale, dtype=float)
    r = np.asarray(r_load, dtype=float)
    rt = r + rs
    c = 1.0 + rt / rsh
    k = rt / a
    b = il + i0
    # u = b - c * I solves (k u / c) e^(k u / c) = (k i0 / c) e^(k b / c); evaluate in log space to avoid overflow.
    log_arg = np.log(k * i0 / c) + k * b / c
    w = _lambertw_exp(log_arg)
    u = w * c / k
    i = np.clip((b - u) / c, 0.0, None)
    i = np.where(np.asarray(g_eff) <= 0, 0.0, i)
    return i * r, i


def _lambertw_exp(log_x):
    """W(exp(log_x)) for large arguments without overflow (asymptotic expansion above exp(500))."""
    log_x = np.asarray(log_x, dtype=float)
    out = np.empty_like(log_x)
    small = log_x < 500
    out[small] = lambertw(np.exp(log_x[small])).real
    lx = log_x[~small]
    llx = np.log(lx)
    out[~small] = lx - llx + llx / lx
    return out


def p_expected(sdm: SdmParams, g, t_cell, r_load) -> np.ndarray:
    """Expected power (W) of a healthy panel at the fixed-load operating point (the target definition)."""
    v, i = operating_point(sdm, g, t_cell, r_load)
    return v * i


def p_mpp(sdm: SdmParams, g, t_cell) -> np.ndarray:
    """Maximum power (W) an MPPT would extract: informative only, never the regression target."""
    out = pvlib.pvsystem.singlediode(*params_at(sdm, g, t_cell))
    return np.where(np.asarray(g) <= 0, 0.0, np.asarray(out["p_mp"], dtype=float))


def iv_reference(sdm: SdmParams, g=1000.0, t_cell=25.0) -> dict:
    out = pvlib.pvsystem.singlediode(*params_at(sdm, g, t_cell))
    return {k: float(np.ravel(out[k])[0]) for k in ("i_sc", "v_oc", "i_mp", "v_mp", "p_mp")}
