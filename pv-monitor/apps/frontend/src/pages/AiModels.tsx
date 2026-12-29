import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowRight, BrainCircuit, CheckCircle2, CircleHelp, CloudSun, Cpu, Gauge, Sun, TriangleAlert, Waves } from "lucide-react";
import { Badge, Card, ErrorBox, Skeleton } from "../components/ui";
import { api, qs } from "../lib/api";
import { useDevices } from "../lib/hooks";
import { useUi } from "../lib/store";

type Latest = {
  telemetry: { ts: string; v: number; i: number; g: number; t: number; p: number } | null;
  prediction: { ts: string; class: string | null; confidence: number | null; p_pred: number | null; model_version: string | null; status: "ok" | "unavailable"; irradiance_source: string | null; reason: string | null } | null;
};
type ModelInfo = {
  service_version: string;
  data_status: string;
  window_s: number;
  minimum_irradiance_w_m2: number;
  classifier_classes: string[];
  classifier_features: string[];
  power_features: string[];
  forecast_horizons_h: number[];
} | { available: false };

const copy = {
  fr: {
    title: "Chaîne d’intelligence artificielle", subtitle: "Comment les mesures du panneau traversent les modèles pv-ml.", live: "État du modèle pour l’appareil sélectionné", loading: "Chargement…", noDevice: "Sélectionne un appareil pour voir son état IA.",
    unavailable: "Prédiction indisponible", ready: "Prédiction disponible", noReading: "Aucune mesure reçue.", reason: "Motif", classTitle: "1. Détection de défauts", classDesc: "XGBoost multiclasse analyse une fenêtre de mesures et estime l’état du panneau.", powerTitle: "2. Puissance attendue", powerDesc: "XGBoost estime la puissance d’un panneau sain dans les conditions observées.", forecastTitle: "3. Prévision de production", forecastDesc: "Modèles horaires estiment la production de 1 à 24 heures à partir de l’historique.", inputs: "Mesures ESP32", features: "Variables calculées", result: "Résultat", classes: "Classes", normal: "Normal", dust: "Poussière", shade: "Ombrage partiel", short: "Court-circuit", window: "Fenêtre", seconds: "secondes", irrLimit: "Irradiance minimale", noSensor: "Irradiance non mesurée", fallback: "Irradiance synthétique de repli", sensor: "Capteur", simulated: "Simulé", measured: "Mesuré", reasonWarming: "Le modèle attend une fenêtre complète de mesures valides.", reasonUnknown: "Le service IA n’a pas fourni de motif détaillé.", forecastIntegration: "La prévision n’est pas encore calculée dans la chaîne actuelle : le service demande un historique horaire d’au moins 48 heures.", evidence: "Performances publiées", simulationOnly: "Évaluées uniquement sur données simulées — résultats provisoires, pas une validation terrain.", binary: "Détection binaire : rappel 99,8 %, précision 99,5 % sur le jeu de test simulé.", multiclass: "Classification multiclasse : F1 macro 0,924 sur données simulées.", outOfRange: "Une mesure hors de la plage d’entraînement peut produire une classe, mais cette sortie doit être interprétée avec prudence.", architecture: "Architecture", noInfo: "Métadonnées du service ML indisponibles.", version: "Version du service", confidence: "Confiance", predictedPower: "Puissance estimée", measuredPower: "Puissance mesurée", unavailableIrr: "Aucune valeur d’irradiance mesurée. Le résultat IA utilise une valeur synthétique si le mode de repli est actif.",
  },
  en: {
    title: "Artificial intelligence pipeline", subtitle: "How panel measurements move through the pv-ml models.", live: "Model status for selected device", loading: "Loading…", noDevice: "Select a device to see its AI status.",
    unavailable: "Prediction unavailable", ready: "Prediction available", noReading: "No measurements received.", reason: "Reason", classTitle: "1. Fault detection", classDesc: "Multiclass XGBoost analyzes a measurement window and estimates panel condition.", powerTitle: "2. Expected power", powerDesc: "XGBoost estimates healthy-panel power under observed conditions.", forecastTitle: "3. Production forecast", forecastDesc: "Hourly models estimate production 1 to 24 hours ahead from history.", inputs: "ESP32 measurements", features: "Calculated features", result: "Result", classes: "Classes", normal: "Normal", dust: "Dust", shade: "Partial shading", short: "Short circuit", window: "Window", seconds: "seconds", irrLimit: "Minimum irradiance", noSensor: "Irradiance not measured", fallback: "Synthetic fallback irradiance", sensor: "Sensor", simulated: "Simulated", measured: "Measured", reasonWarming: "The model is waiting for a complete valid measurement window.", reasonUnknown: "The AI service did not provide a detailed reason.", forecastIntegration: "Forecasting is not yet calculated in the current pipeline: the service requires at least 48 hours of hourly history.", evidence: "Published performance", simulationOnly: "Evaluated only on simulated data — provisional results, not field validation.", binary: "Binary detection: 99.8% recall, 99.5% precision on the simulated test set.", multiclass: "Multiclass classification: macro F1 0.924 on simulated data.", outOfRange: "A measurement outside the training range may still produce a class, but interpret it cautiously.", architecture: "Architecture", noInfo: "ML service metadata unavailable.", version: "Service version", confidence: "Confidence", predictedPower: "Estimated power", measuredPower: "Measured power", unavailableIrr: "No measured irradiance. The AI result uses a synthetic value if fallback mode is active.",
  },
} as const;

const labelClass = (name: string, lang: "fr" | "en") => ({ normal: lang === "fr" ? "Normal" : "Normal", dust: lang === "fr" ? "Poussière" : "Dust", partial_shading: lang === "fr" ? "Ombrage partiel" : "Partial shading", short_circuit: lang === "fr" ? "Court-circuit" : "Short circuit" })[name] ?? name;

export default function AiModelsPage() {
  const lang = useUi((s) => s.lang);
  const t = copy[lang];
  const { deviceId } = useDevices();
  const latest = useQuery({ queryKey: ["ai-models-latest", deviceId], enabled: !!deviceId, queryFn: () => api<Latest>(`/devices/${encodeURIComponent(deviceId!)}/latest`), refetchInterval: 8000 });
  const info = useQuery({ queryKey: ["ai-model-info"], queryFn: () => api<ModelInfo>("/ml/info"), refetchInterval: 60000 });
  const telemetry = latest.data?.telemetry;
  const prediction = latest.data?.prediction;
  const ready = prediction?.status === "ok";
  const irradianceSimulated = prediction?.irradiance_source?.includes("synthetic") ?? false;
  const modelInfo = info.data && "service_version" in info.data ? info.data : null;
  const infoAvailable = modelInfo !== null;
  const features = modelInfo?.classifier_features ?? [];
  const powerFeatures = modelInfo?.power_features ?? [];

  return (
    <div className="grid gap-4">
      <header>
        <h1 className="text-xl font-semibold">{t.title}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.subtitle}</p>
      </header>

      <Card title={t.live} actions={ready ? <Badge tone="normal" icon={CheckCircle2}>{t.ready}</Badge> : <Badge tone="warning" icon={CircleHelp}>{t.unavailable}</Badge>}>
        {!deviceId ? <p className="text-sm text-fg-muted">{t.noDevice}</p> : latest.isLoading ? <Skeleton className="h-20" /> : latest.error ? <ErrorBox error={latest.error} onRetry={() => void latest.refetch()} /> : (
          <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[["V", telemetry?.v, "V"], ["I", telemetry?.i, "A"], ["P", telemetry?.p, "W"], ["G", telemetry?.g, "W/m²"]].map(([name, value, unit]) => (
                <div key={String(name)} className="rounded-md border border-border bg-bg p-3"><p className="text-xs text-fg-muted">{String(name)}</p><p className="num mt-1 text-lg">{typeof value === "number" ? value.toFixed(2) : "—"} <span className="text-xs text-fg-muted">{String(unit)}</span></p></div>
              ))}
            </div>
            <div className="rounded-md border border-border bg-bg p-3 text-sm">
              {!telemetry ? <p className="text-fg-muted">{t.noReading}</p> : <>
                <p className="flex items-center gap-2 font-medium">{irradianceSimulated ? <Badge tone="warning" icon={CloudSun}>{t.fallback}</Badge> : telemetry.g > 0 ? <Badge tone="normal" icon={Sun}>{t.sensor}: {t.measured}</Badge> : <Badge tone="warning" icon={CloudSun}>{t.noSensor}</Badge>}</p>
                {ready ? <div className="mt-3 grid gap-1 text-fg-muted">
                  <p>{t.result}: <strong className="text-fg">{labelClass(prediction.class ?? "", lang)}</strong>{prediction.confidence !== null && <> · {t.confidence} {(prediction.confidence * 100).toFixed(1)}%</>}</p>
                  <p>{t.predictedPower}: <strong className="text-fg">{prediction.p_pred?.toFixed(2)} W</strong> · {t.measuredPower} {telemetry.p.toFixed(2)} W</p>
                  {prediction.model_version && <p>{prediction.model_version}</p>}
                </div> : prediction ? <p className="mt-3 text-warning">{t.reason}: {prediction.reason || t.reasonUnknown}</p> : <p className="mt-3 text-fg-muted">{t.reason}: {t.reasonWarming}</p>}
              </>}
            </div>
          </div>
        )}
      </Card>

      <section aria-labelledby="ai-architecture-title">
        <h2 id="ai-architecture-title" className="mb-3 text-sm font-semibold uppercase tracking-wide text-fg-muted">{t.architecture}</h2>
        <div className="grid gap-3 xl:grid-cols-[1fr_auto_1fr_auto_1fr] xl:items-stretch">
          <Card className="h-full"><div className="mb-3 flex items-center gap-2 text-accent"><Waves className="h-5 w-5"/><h3 className="font-semibold">{t.inputs}</h3></div><p className="text-sm text-fg-muted">V · I · G · température · horodatage</p><p className="mt-2 text-xs text-fg-muted">ESP32 → MQTT → backend</p></Card>
          <div className="hidden items-center justify-center text-fg-muted xl:flex"><ArrowRight aria-hidden/></div><div className="flex justify-center text-fg-muted xl:hidden"><ArrowDown aria-hidden/></div>
          <Card className="h-full"><div className="mb-3 flex items-center gap-2 text-accent"><BrainCircuit className="h-5 w-5"/><h3 className="font-semibold">pv-ml</h3></div><p className="text-sm text-fg-muted">3 tâches de modélisation · mesures agrégées en fenêtres</p><p className="mt-2 text-xs text-fg-muted">{modelInfo ? `${t.window}: ${modelInfo.window_s} ${t.seconds}` : t.loading}</p></Card>
          <div className="hidden items-center justify-center text-fg-muted xl:flex"><ArrowRight aria-hidden/></div><div className="flex justify-center text-fg-muted xl:hidden"><ArrowDown aria-hidden/></div>
          <Card className="h-full"><div className="mb-3 flex items-center gap-2 text-accent"><Gauge className="h-5 w-5"/><h3 className="font-semibold">{t.result}</h3></div><p className="text-sm text-fg-muted">Classe · puissance attendue · prévision horaire</p><p className="mt-2 text-xs text-fg-muted">API ML → dashboard</p></Card>
        </div>
      </section>

      <section className="grid gap-3 lg:grid-cols-3" aria-label={t.architecture}>
        <Card title={t.classTitle}>
          <p className="text-sm text-fg-muted">{t.classDesc}</p>
          <p className="mt-3 text-xs font-medium">{t.classes}</p><div className="mt-2 flex flex-wrap gap-1.5">{["normal", "dust", "partial_shading", "short_circuit"].map((x) => <Badge key={x} tone="info">{labelClass(x, lang)}</Badge>)}</div>
          <p className="mt-3 text-xs text-fg-muted">{t.window}: {modelInfo?.window_s ?? 30} {t.seconds} · {t.irrLimit}: {modelInfo?.minimum_irradiance_w_m2 ?? 150} W/m²</p>
          <details className="mt-3"><summary className="cursor-pointer text-xs font-medium">{t.features}</summary><p className="mt-2 break-words text-xs leading-5 text-fg-muted">{features.length ? features.join(" · ") : "g_mean · t_mean · PR · ratios · stabilité · angle solaire"}</p></details>
        </Card>
        <Card title={t.powerTitle}>
          <p className="text-sm text-fg-muted">{t.powerDesc}</p><p className="mt-3 text-xs text-fg-muted">Entrées : {powerFeatures.length ? powerFeatures.join(" · ") : "irradiance · température · position solaire"}</p>
          <p className="mt-3 text-xs text-fg-muted">Sortie : puissance attendue, comparée à la puissance mesurée.</p>
        </Card>
        <Card title={t.forecastTitle}>
          <p className="text-sm text-fg-muted">{t.forecastDesc}</p><p className="mt-3 text-xs text-fg-muted">Horizons configurés : {modelInfo ? `${modelInfo.forecast_horizons_h.join(", ")} h` : "1, 3, 6, 12, 24 h"}</p>
          <p className="mt-3 text-xs text-warning">{t.forecastIntegration}</p>
        </Card>
      </section>

      <Card title={t.evidence}>
        <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-bg p-3 text-sm"><TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning"/><div><p className="font-medium">{t.simulationOnly}</p><p className="mt-1 text-fg-muted">{t.binary} {t.multiclass}</p></div></div>
        <p className="mt-3 text-xs text-fg-muted">{t.outOfRange} {t.unavailableIrr}</p>
        {modelInfo && <p className="mt-2 text-xs text-fg-muted">{t.version}: {modelInfo.service_version} · {modelInfo.data_status}</p>}
        {info.data && !infoAvailable && <p className="mt-2 text-xs text-warning">{t.noInfo}</p>}
      </Card>
    </div>
  );
}
