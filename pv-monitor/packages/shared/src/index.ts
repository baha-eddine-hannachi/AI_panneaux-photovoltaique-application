import { z } from "zod";

// ---- MQTT contract ---------------------------------------------------------
export const TelemetryPayload = z.object({
  ts: z.number().int().positive(), // unix seconds (or ms: normalised by the backend)
  v: z.number().finite(),
  i: z.number().finite(),
  g: z.number().finite(),
  t: z.number().finite(),
  p: z.number().finite().optional(),
  pressure: z.number().finite().optional(),
  fw: z.string().max(32).optional(),
});
export type TelemetryPayload = z.infer<typeof TelemetryPayload>;

export const StatusPayload = z.object({ online: z.boolean() });

/** Physical plausibility ranges: a value outside is rejected, not stored. */
export const PHYSICAL_RANGE = {
  v: [-1, 100],
  i: [-20, 30],
  g: [0, 1500],
  t: [-40, 125],
  pressure: [300, 1100],
} as const;

export const PV_CLASSES = ["normal", "partial_shading", "dust", "short_circuit"] as const;
export type PvClass = (typeof PV_CLASSES)[number];
export type PanelState = PvClass | "offline" | "unknown";

// ---- Thresholds (stored in settings, editable from the UI) -----------------
export const Thresholds = z.object({
  v_max: z.number().positive().max(100),
  i_max: z.number().positive().max(50),
  t_max: z.number().min(0).max(150),
  p_drop_pct: z.number().min(1).max(100),
  p_drop_window_s: z.number().int().min(1).max(600),
  residual_rel: z.number().min(0.01).max(1),
  confidence_min: z.number().min(0).max(1),
  offline_after_s: z.number().int().min(2).max(3600),
  reminder_s: z.number().int().min(10).max(86400),
  stuck_samples: z.number().int().min(5).max(600),
  escalate_after_min: z.number().int().min(1).max(1440),
  p_nominal_w: z.number().positive().max(100_000),
  panel_area_m2: z.number().positive().max(1000),
});
export type Thresholds = z.infer<typeof Thresholds>;

export const DEFAULT_THRESHOLDS: Thresholds = {
  v_max: 30,
  i_max: 10,
  t_max: 75,
  p_drop_pct: 40,
  p_drop_window_s: 10,
  residual_rel: 0.2,
  confidence_min: 0.6,
  offline_after_s: 15,
  reminder_s: 300,
  stuck_samples: 30,
  escalate_after_min: 10,
  p_nominal_w: 3.5,
  panel_area_m2: 0.65,
};

// ---- Audit log -------------------------------------------------------------
export const LEVELS = ["debug", "info", "warn", "error", "fatal"] as const;
export type Level = (typeof LEVELS)[number];
export const CATEGORIES = ["fault", "electrical", "device", "data_integrity", "system", "security", "admin"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface EventDef {
  category: Category;
  level: Level;
  alert: boolean;
  fr: string;
  en: string;
}

/** Event-code catalogue: the single source of truth (README table is generated from it). */
export const EVENT_CODES = {
  PV_SHORT_CIRCUIT_DETECTED: { category: "fault", level: "fatal", alert: true, fr: "Court-circuit détecté", en: "Short circuit detected" },
  PV_PARTIAL_SHADING_DETECTED: { category: "fault", level: "error", alert: true, fr: "Ombrage partiel détecté", en: "Partial shading detected" },
  PV_DUST_DETECTED: { category: "fault", level: "warn", alert: true, fr: "Encrassement (poussière) détecté", en: "Dust (soiling) detected" },
  RESIDUAL_ANOMALY: {
    category: "fault",
    level: "error",
    alert: true,
    fr: "Écart anormal entre puissance mesurée et prédite",
    en: "Abnormal gap between measured and predicted power",
  },
  LOW_MODEL_CONFIDENCE: { category: "fault", level: "warn", alert: false, fr: "Confiance du modèle sous le minimum", en: "Model confidence below minimum" },
  OVER_VOLTAGE: { category: "electrical", level: "error", alert: true, fr: "Surtension", en: "Over-voltage" },
  OVER_CURRENT: { category: "electrical", level: "error", alert: true, fr: "Surintensité", en: "Over-current" },
  OVER_TEMPERATURE: { category: "electrical", level: "error", alert: true, fr: "Surchauffe du panneau", en: "Over-temperature" },
  REVERSE_CURRENT: { category: "electrical", level: "error", alert: true, fr: "Courant inverse", en: "Reverse current" },
  SUDDEN_POWER_DROP: { category: "electrical", level: "error", alert: true, fr: "Chute brutale de puissance", en: "Sudden power drop" },
  DEVICE_OFFLINE: { category: "device", level: "error", alert: true, fr: "Appareil hors ligne", en: "Device offline" },
  DEVICE_ONLINE: { category: "device", level: "info", alert: false, fr: "Appareil en ligne", en: "Device online" },
  DEVICE_REGISTERED: { category: "device", level: "info", alert: false, fr: "Nouvel appareil enregistré", en: "New device registered" },
  FIRMWARE_CHANGED: { category: "device", level: "warn", alert: false, fr: "Version du firmware modifiée", en: "Firmware version changed" },
  CLOCK_DRIFT: { category: "device", level: "warn", alert: false, fr: "Dérive d'horloge de l'appareil", en: "Device clock drift" },
  SENSOR_STUCK: { category: "device", level: "error", alert: true, fr: "Capteur figé (valeurs constantes)", en: "Sensor stuck (flat-lined values)" },
  PAYLOAD_REJECTED: { category: "data_integrity", level: "warn", alert: false, fr: "Message MQTT rejeté", en: "MQTT payload rejected" },
  BATCH_INSERT_FAILED: { category: "data_integrity", level: "error", alert: false, fr: "Échec d'insertion par lot", en: "Batch insert failed" },
  TELEMETRY_GAP: { category: "data_integrity", level: "warn", alert: false, fr: "Trou dans la série temporelle", en: "Gap in the time series" },
  MQTT_DISCONNECTED: { category: "system", level: "error", alert: false, fr: "Connexion au broker MQTT perdue", en: "MQTT broker disconnected" },
  MQTT_CONNECTED: { category: "system", level: "info", alert: false, fr: "Connexion au broker MQTT établie", en: "MQTT broker connected" },
  DB_ERROR: { category: "system", level: "error", alert: false, fr: "Erreur de base de données", en: "Database error" },
  AUDIT_REPLAYED: {
    category: "system",
    level: "warn",
    alert: false,
    fr: "Événements rejoués après une panne de base",
    en: "Events replayed after a database outage",
  },
  ML_UNAVAILABLE: {
    category: "system",
    level: "error",
    alert: true,
    fr: "Service ML indisponible (circuit ouvert)",
    en: "ML service unavailable (circuit open)",
  },
  JOB_FAILED: { category: "system", level: "error", alert: false, fr: "Échec d'une tâche planifiée", en: "Scheduled job failed" },
  LOGIN_SUCCESS: { category: "security", level: "info", alert: false, fr: "Connexion réussie", en: "Login success" },
  LOGIN_FAILED: { category: "security", level: "warn", alert: false, fr: "Échec de connexion", en: "Login failed" },
  TOKEN_REFRESH_FAILED: { category: "security", level: "warn", alert: false, fr: "Échec du renouvellement de jeton", en: "Token refresh failed" },
  PERMISSION_DENIED: { category: "security", level: "warn", alert: false, fr: "Accès refusé", en: "Permission denied" },
  THRESHOLDS_CHANGED: { category: "admin", level: "info", alert: false, fr: "Seuils modifiés", en: "Thresholds changed" },
  USER_CREATED: { category: "admin", level: "info", alert: false, fr: "Utilisateur créé", en: "User created" },
  ALERT_ACKNOWLEDGED: { category: "admin", level: "info", alert: false, fr: "Alerte acquittée", en: "Alert acknowledged" },
  ALERT_RESOLVED: { category: "admin", level: "info", alert: false, fr: "Alerte résolue", en: "Alert resolved" },
  REPORT_GENERATED: { category: "admin", level: "info", alert: false, fr: "Rapport généré", en: "Report generated" },
  REPORT_DOWNLOADED: { category: "admin", level: "info", alert: false, fr: "Rapport téléchargé", en: "Report downloaded" },
  LOGS_EXPORTED: { category: "admin", level: "info", alert: false, fr: "Journal exporté", en: "Logs exported" },
  DEVICE_COMMAND_SENT: { category: "admin", level: "info", alert: false, fr: "Commande envoyée à l'appareil", en: "Command sent to device" },
} as const satisfies Record<string, EventDef>;
export type EventCode = keyof typeof EVENT_CODES;

export const isCritical = (level: Level) => level === "error" || level === "fatal";

export interface AuditRecord {
  id: number;
  ts: string;
  level: Level;
  category: Category;
  event_code: EventCode;
  message: string;
  device_id: string | null;
  site_id: string | null;
  actor: string;
  correlation_id: string | null;
  context: Record<string, unknown>;
  alert_id: number | null;
  phase: "onset" | "reminder" | "recovered" | "single";
}

export interface TelemetryRow {
  device_id: string;
  ts: string;
  v: number;
  i: number;
  g: number;
  t: number;
  p: number;
  pressure: number | null;
  efficiency: number | null;
  pr: number | null;
  p_tcorr: number | null;
}
export interface PredictionRow {
  device_id: string;
  ts: string;
  class: PvClass | null;
  confidence: number | null;
  p_pred: number | null;
  residual: number | null;
  residual_rel: number | null;
  model_version: string | null;
  irradiance_source?: string | null;
  reason?: string | null;
  status: "ok" | "unavailable";
}
export interface AlertRow {
  id: number;
  device_id: string | null;
  type: EventCode;
  severity: Level;
  status: "open" | "ack" | "resolved";
  message: string;
  opened_at: string;
  ack_at: string | null;
  ack_by: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
}
export type WsEvent =
  | { type: "telemetry"; data: TelemetryRow }
  | { type: "prediction"; data: PredictionRow }
  | { type: "alert"; data: AlertRow }
  | { type: "device_status"; data: { device_id: string; online: boolean } }
  | { type: "log"; data: AuditRecord };

/** Derived values computed server-side from one sample. */
export function derive(s: { v: number; i: number; g: number; t: number }, th: Pick<Thresholds, "p_nominal_w" | "panel_area_m2">) {
  const p = s.v * s.i;
  const lit = s.g >= 50; // below this, ratios are meaningless noise
  const efficiency = lit ? p / (s.g * th.panel_area_m2) : null;
  const pr = lit ? p / th.p_nominal_w / (s.g / 1000) : null;
  const gamma = -0.004; // typical c-Si power temperature coefficient (1/°C)
  const p_tcorr = p / (1 + gamma * (s.t - 25));
  return { p, efficiency, pr, p_tcorr };
}
