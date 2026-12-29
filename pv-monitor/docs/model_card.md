# PV panel model card

## Inspection status

The four `.joblib` artifacts from the workspace are copied into `services/ml-stub/models/` so the existing ML container can inspect them. Their notebook source, the regression metadata JSON, and serialized pickle names were inspected. Full Python `joblib.load()` inspection was not possible in the host environment because `joblib`, scikit-learn, and XGBoost are not installed there. The FastAPI container reports actual load failures in `/model-info`; it does not claim that an artifact loaded when it did not.

## Artifacts and compatibility

| Artifact | Notebook structure / expected inputs | Target / labels | Panel compatibility |
|---|---|---|---|
| `best_classifier.joblib` | Notebook saves a bundle with `model`, `label_encoder`, and `features`. Features are high-rate waveform window summaries: `Ipv`, `Vpv`, `Vdc`, phase voltages/currents, `Iabc`, `If`, `Vabc`, `Vf`, plus derived `Ppv`; each signal uses mean, standard deviation, min, max, RMS, and peak-to-peak. | `Normal` and `Fault1`–`Fault7`; fault names are not mapped to the project's four labels. | **No.** 1 Hz V/I/G/T measurements cannot recreate these waveform windows. The notebook says the classes are not the panel's Normal/Shading/Dust/Short-circuit set. The selected serialized estimator type still needs runtime inspection. |
| `best_regression_model.joblib` | Serialized scikit-learn pipeline. Inputs, in order: `IRRADIATION` (kW/m²), `MODULE_TEMPERATURE` (°C), `AMBIENT_TEMPERATURE` (°C). | `AC_POWER`, kW from the source plant dataset. | **No for this panel.** It is callable through `POST /predict/plant/regression` using the source plant feature contract; it must not be treated as a panel-watt model. |
| `anomaly_detector.joblib` | Dictionary containing a fitted regression pipeline, threshold, threshold method, p99 threshold, power floor, and feature/target names. | Plant-level `AC_POWER` residual in kW; fault examples were simulated for evaluation. | **No for this panel.** It is callable through `POST /predict/plant/anomaly` with plant irradiance, both plant temperatures, and measured AC power. Its threshold is calibrated to the source plant dataset. |
| `pv_forecast_xgb.joblib` | Bundle keys include `models`, `horizons`, `freq`, `features`, anomaly/day thresholds and parameters. Notebook uses hourly p/g/t lag and rolling/calendar features at horizons 1, 3, 6, 12, 24 h. | Future power in W. | **No for this panel as saved.** When `pv_data.csv` is absent the notebook synthesizes data using `P = 0.15 × 1.6 × 4 × G × temperature_factor`, which is roughly 960 W at 1000 W/m². The 3.5 W panel scale is about 274 times smaller. Its notebook metrics are not real-panel validation. |

## Reported regression metadata (source-model results, not panel results)

The regression metadata reports a time-ordered test interval from 2020-06-08 to 2020-06-17, 453 rows, R² 0.98975, RMSE 32.28 kW, and MAE 24.76 kW. These figures describe the multi-inverter dataset only. They must not be presented as performance on the 3.5 W panel.

## Runtime behavior

- `GET /health` reports registry and loaded model counts.
- `GET /model-info` reports each file's presence, load status, feature/target contract, compatibility, and reason.
- `POST /predict/plant/regression` runs the saved regression pipeline with `irradiation_kw_m2`, `module_temperature_c`, and `ambient_temperature_c`; output is AC kW for the source plant model.
- `POST /predict/plant/anomaly` applies the saved plant detector to those features plus `measured_ac_power_kw` and returns its residual, threshold, and anomaly flag.
- `POST /predict` validates panel ranges and returns `unavailable` for daytime panel samples until a compatible model is trained and checked. It does not fabricate a class or confidence.
- Panel endpoints `/predict/class`, `/predict/power`, and `/forecast` remain unavailable while no compatible panel model exists. The plant endpoints are separate and are not wired into panel telemetry.

## Minimal next training step

Collect real panel rows with calibrated V, I, G and panel temperature, and a correct state label. Re-train the four-class classifier and watt regressor on those rows. Train the forecaster on a continuous real hourly series, use time-block splits, and compare against persistence/clear-sky baselines. Calibrate anomaly residual thresholds on a separate normal validation period, then quantify on real labelled test windows.

Do not run or advertise any of the current bundles as validated panel models until this step is done.
