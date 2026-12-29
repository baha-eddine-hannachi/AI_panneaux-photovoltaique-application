import { create } from "zustand";
import type { AlertRow, AuditRecord, PanelState, PredictionRow, TelemetryRow } from "@pv/shared";

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string | null) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* storage unavailable */
  }
};

export interface User {
  id: number;
  email: string;
  role: "admin" | "viewer";
}
interface AuthState {
  access: string | null;
  refresh: string | null;
  user: User | null;
  setSession: (a: string, r: string, u: User) => void;
  clear: () => void;
}
export const useAuth = create<AuthState>((set) => ({
  access: read("pv.access"),
  refresh: read("pv.refresh"),
  user: JSON.parse(read("pv.user") ?? "null"),
  setSession: (a, r, u) => {
    write("pv.access", a);
    write("pv.refresh", r);
    write("pv.user", JSON.stringify(u));
    set({ access: a, refresh: r, user: u });
  },
  clear: () => {
    ["pv.access", "pv.refresh", "pv.user"].forEach((k) => write(k, null));
    set({ access: null, refresh: null, user: null });
  },
}));

interface UiState {
  theme: "dark" | "light";
  lang: "fr" | "en";
  deviceId: string | null;
  setTheme: (t: UiState["theme"]) => void;
  setLang: (l: UiState["lang"]) => void;
  setDevice: (d: string) => void;
}
export const useUi = create<UiState>((set) => ({
  theme: (read("pv.theme") as UiState["theme"]) ?? "dark",
  lang: (read("pv.lang") as UiState["lang"]) ?? "fr",
  deviceId: read("pv.device"),
  setTheme: (theme) => {
    write("pv.theme", theme);
    set({ theme });
  },
  setLang: (lang) => {
    write("pv.lang", lang);
    set({ lang });
  },
  setDevice: (deviceId) => {
    write("pv.device", deviceId);
    set({ deviceId });
  },
}));

/** Realtime state fed by the WebSocket. Ring buffers are capped so memory stays bounded. */
export interface LivePoint {
  ts: number;
  p: number;
  p_pred: number | null;
  anomaly: boolean;
}
interface LiveState {
  connected: boolean;
  telemetry: Record<string, TelemetryRow>;
  prediction: Record<string, PredictionRow>;
  online: Record<string, boolean>;
  series: Record<string, LivePoint[]>;
  critical: AuditRecord[];
  lastAlert: AlertRow | null;
  alertsVersion: number;
  replay: { deviceId: string; state: PanelState; telemetry: Pick<TelemetryRow, "v" | "i" | "g" | "t" | "p">; label: string } | null;
  setConnected: (c: boolean) => void;
  pushTelemetry: (t: TelemetryRow) => void;
  pushPrediction: (p: PredictionRow) => void;
  setOnline: (d: string, o: boolean) => void;
  pushCritical: (r: AuditRecord) => void;
  pushAlert: (a: AlertRow) => void;
  setReplay: (r: LiveState["replay"]) => void;
}
const SERIES_MAX = 3600;
export const useLive = create<LiveState>((set) => ({
  connected: false,
  telemetry: {},
  prediction: {},
  online: {},
  series: {},
  critical: [],
  lastAlert: null,
  alertsVersion: 0,
  replay: null,
  setConnected: (connected) => set({ connected }),
  pushTelemetry: (t) =>
    set((s) => {
      const arr = (s.series[t.device_id] ?? []).concat({ ts: Date.parse(t.ts), p: t.p, p_pred: null, anomaly: false });
      return {
        telemetry: { ...s.telemetry, [t.device_id]: t },
        online: { ...s.online, [t.device_id]: true },
        series: { ...s.series, [t.device_id]: arr.length > SERIES_MAX ? arr.slice(-SERIES_MAX) : arr },
      };
    }),
  pushPrediction: (p) =>
    set((s) => {
      const arr = s.series[p.device_id];
      if (arr) {
        const ts = Date.parse(p.ts);
        for (let k = arr.length - 1; k >= Math.max(0, arr.length - 20); k--)
          if (arr[k]!.ts === ts) {
            arr[k] = { ...arr[k]!, p_pred: p.p_pred, anomaly: p.residual_rel !== null && Math.abs(p.residual_rel) > 0.2 };
            break;
          }
      }
      return { prediction: { ...s.prediction, [p.device_id]: p }, series: arr ? { ...s.series, [p.device_id]: [...arr] } : s.series };
    }),
  setOnline: (d, o) => set((s) => ({ online: { ...s.online, [d]: o } })),
  pushCritical: (r) => set((s) => ({ critical: [r, ...s.critical].slice(0, 200) })),
  pushAlert: (a) => set((s) => ({ lastAlert: a, alertsVersion: s.alertsVersion + 1 })),
  setReplay: (replay) => set({ replay }),
}));
