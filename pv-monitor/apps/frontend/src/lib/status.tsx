import { AlertOctagon, AlertTriangle, CheckCircle2, CloudSun, HelpCircle, Info, WifiOff, Zap, type LucideIcon } from "lucide-react";
import type { Level, PanelState } from "@pv/shared";
import type { Key } from "./i18n";

export type Tone = "normal" | "warning" | "critical" | "offline" | "info";
/** One place that maps a state to tone + icon + label, so colour never carries meaning alone. */
export const STATE_META: Record<PanelState, { tone: Tone; icon: LucideIcon; label: Key }> = {
  normal: { tone: "normal", icon: CheckCircle2, label: "normal" },
  dust: { tone: "warning", icon: CloudSun, label: "dust" },
  partial_shading: { tone: "warning", icon: AlertTriangle, label: "partial_shading" },
  short_circuit: { tone: "critical", icon: Zap, label: "short_circuit" },
  offline: { tone: "offline", icon: WifiOff, label: "offline" },
  unknown: { tone: "offline", icon: HelpCircle, label: "unknown" },
};
export const LEVEL_META: Record<Level, { tone: Tone; icon: LucideIcon }> = {
  debug: { tone: "offline", icon: Info },
  info: { tone: "info", icon: Info },
  warn: { tone: "warning", icon: AlertTriangle },
  error: { tone: "critical", icon: AlertTriangle },
  fatal: { tone: "critical", icon: AlertOctagon },
};
export const TONE_CLASS: Record<Tone, string> = {
  normal: "text-normal bg-normal-bg border-normal/40",
  warning: "text-warning bg-warning-bg border-warning/40",
  critical: "text-critical bg-critical-bg border-critical/40",
  offline: "text-offline bg-offline-bg border-offline/40",
  info: "text-info bg-info-bg border-info/40",
};
