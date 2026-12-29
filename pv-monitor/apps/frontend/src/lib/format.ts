import { useUi } from "./store";

const locale = () => (useUi.getState().lang === "fr" ? "fr-FR" : "en-GB");
export const num = (v: number | null | undefined, d = 1) =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : v.toLocaleString(locale(), { minimumFractionDigits: d, maximumFractionDigits: d });
export const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined ? "—" : `${num(v * 100, d)} %`);
export const dateTime = (v: string | number | Date) =>
  new Date(v).toLocaleString(locale(), { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
export const time = (v: string | number | Date) => new Date(v).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" });
export const duration = (s: number) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
export const ago = (v: string | number) => {
  const s = (Date.now() - new Date(v).getTime()) / 1000;
  return s < 0 ? "0 s" : duration(s);
};
/** <input type="datetime-local"> value in local time. */
export const toLocalInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
