import { lazy, Suspense, useEffect, useState, type FormEvent } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Toaster } from "sonner";
import { Activity, BarChart3, Bell, BrainCircuit, FileText, Languages, LogOut, Moon, ScrollText, Settings, Sun, Sunrise, Zap } from "lucide-react";
import { clsx } from "clsx";
import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "./lib/api";
import { useAuth, useLive, useUi, type User } from "./lib/store";
import { useRealtime } from "./lib/ws";
import { useT, type Key } from "./lib/i18n";
import { useDevices } from "./lib/hooks";
import { Button, ErrorBox, Field, Input, Select, Skeleton } from "./components/ui";
import { LivePage } from "./pages/Live";

const AnalyticsPage = lazy(() => import("./pages/Analytics"));
const ForecastPage = lazy(() => import("./pages/Forecast"));
const AlertsPage = lazy(() => import("./pages/Alerts"));
const LogsPage = lazy(() => import("./pages/Logs"));
const ReportsPage = lazy(() => import("./pages/Reports"));
const SettingsPage = lazy(() => import("./pages/Settings"));
const AiModelsPage = lazy(() => import("./pages/AiModels"));

const NAV: { to: string; label: Key; icon: typeof Activity }[] = [
  { to: "/", label: "live", icon: Activity },
  { to: "/analytics", label: "analytics", icon: BarChart3 },
  { to: "/forecast", label: "forecast", icon: Sunrise },
  { to: "/ai-models", label: "aiModels", icon: BrainCircuit },
  { to: "/alerts", label: "alerts", icon: Bell },
  { to: "/logs", label: "logs", icon: ScrollText },
  { to: "/reports", label: "reports", icon: FileText },
  { to: "/settings", label: "settings", icon: Settings },
];

export function App() {
  const theme = useUi((s) => s.theme),
    lang = useUi((s) => s.lang);
  const user = useAuth((s) => s.user);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.lang = lang;
  }, [theme, lang]);
  return (
    <>
      <Toaster theme={theme} position="top-right" richColors closeButton />
      {user ? <Shell /> : <Login />}
    </>
  );
}

function Shell() {
  useRealtime();
  const t = useT(),
    loc = useLocation();
  const { user, clear } = useAuth();
  const { theme, setTheme, lang, setLang, setDevice } = useUi();
  const connected = useLive((s) => s.connected);
  const devices = useDevices();
  const openAlerts = useQuery({
    queryKey: ["alerts", "count", useLive((s) => s.alertsVersion)],
    queryFn: () => api<unknown[]>("/alerts?status=open&limit=500"),
    refetchInterval: 30000,
  });
  useEffect(() => {
    document.title = `${t((NAV.find((n) => n.to === loc.pathname)?.label ?? "app") as Key)} · PV Monitor`;
  }, [loc.pathname, t]);

  return (
    <div className="flex h-full">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-card focus:px-3 focus:py-2"
      >
        {t("skip")}
      </a>
      <nav aria-label="Navigation principale" className="flex w-56 shrink-0 flex-col border-r border-border bg-card max-lg:w-16">
        <div className="flex h-14 items-center gap-2 border-b border-border px-4">
          <Zap className="h-5 w-5 text-accent" aria-hidden />
          <span className="font-semibold max-lg:hidden">PV Monitor</span>
        </div>
        <ul className="flex flex-1 flex-col gap-0.5 p-2">
          {NAV.map(({ to, label, icon: Icon }) => (
            <li key={to}>
              <NavLink
                to={to}
                end={to === "/"}
                title={t(label)}
                className={({ isActive }) =>
                  clsx(
                    "flex h-10 items-center gap-3 rounded-md px-3 text-sm transition-colors",
                    isActive ? "bg-muted font-medium text-fg" : "text-fg-muted hover:bg-muted hover:text-fg",
                  )
                }
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden />
                <span className="max-lg:sr-only">{t(label)}</span>
                {to === "/alerts" && !!openAlerts.data?.length && (
                  <span
                    className="num ml-auto rounded-full bg-critical-bg px-1.5 text-xs font-semibold text-critical max-lg:hidden"
                    aria-label={`${openAlerts.data.length} ${t("open")}`}
                  >
                    {openAlerts.data.length}
                  </span>
                )}
              </NavLink>
            </li>
          ))}
        </ul>
        <div className="border-t border-border p-3 text-xs text-fg-muted max-lg:hidden">
          <div className="truncate" title={user?.email}>
            {user?.email}
          </div>
          <div className="uppercase tracking-wide">{user?.role}</div>
        </div>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
          <label className="flex items-center gap-2 text-sm">
            <span className="text-fg-muted max-sm:sr-only">{t("device")}</span>
            <Select value={devices.deviceId ?? ""} onChange={(e) => setDevice(e.target.value)} aria-label={t("device")} className="min-w-40">
              {!devices.data?.length && <option value="">—</option>}
              {devices.data?.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.site_id})
                </option>
              ))}
            </Select>
          </label>
          <span className={clsx("flex items-center gap-1.5 text-xs font-medium", connected ? "text-normal" : "text-warning")} role="status">
            <span className={clsx("h-2 w-2 rounded-full", connected ? "bg-normal" : "bg-warning")} aria-hidden />
            {connected ? t("realtimeOn") : t("realtimeOff")}
          </span>
          <div className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="sm" onClick={() => setLang(lang === "fr" ? "en" : "fr")} aria-label={t("language")}>
              <Languages className="h-4 w-4" aria-hidden />
              {lang.toUpperCase()}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setTheme(theme === "dark" ? "light" : "dark")} aria-label={t("theme")}>
              {theme === "dark" ? <Sun className="h-4 w-4" aria-hidden /> : <Moon className="h-4 w-4" aria-hidden />}
            </Button>
            <Button variant="ghost" size="sm" onClick={clear}>
              <LogOut className="h-4 w-4" aria-hidden />
              <span className="max-sm:sr-only">{t("signOut")}</span>
            </Button>
          </div>
        </header>
        <main id="main" className="min-h-0 flex-1 overflow-y-auto p-4">
          {devices.error && <ErrorBox error={devices.error} onRetry={() => devices.refetch()} />}
          <Suspense
            fallback={
              <div className="grid gap-3">
                <Skeleton className="h-10" />
                <Skeleton className="h-80" />
              </div>
            }
          >
            <Routes>
              <Route path="/" element={<LivePage />} />
              <Route path="/analytics" element={<AnalyticsPage />} />
              <Route path="/forecast" element={<ForecastPage />} />
              <Route path="/ai-models" element={<AiModelsPage />} />
              <Route path="/alerts" element={<AlertsPage />} />
              <Route path="/logs" element={<LogsPage />} />
              <Route path="/reports" element={<ReportsPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </main>
      </div>
    </div>
  );
}

function Login() {
  const t = useT(),
    setSession = useAuth((s) => s.setSession);
  const [email, setEmail] = useState("admin@pv.local"),
    [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false),
    [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ access_token: string; refresh_token: string; user: User }>("/auth/login", { method: "POST", json: { email, password } });
      setSession(r.access_token, r.refresh_token, r.user);
    } catch (x) {
      setErr(x instanceof ApiError ? x.message : t("error"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-full items-center justify-center p-4">
      <form onSubmit={submit} className="flex w-full max-w-sm flex-col gap-4 rounded-lg border border-border bg-card p-6" aria-labelledby="login-title">
        <div className="flex items-center gap-2">
          <Zap className="h-6 w-6 text-accent" aria-hidden />
          <h1 id="login-title" className="text-lg font-semibold">
            PV Monitor · {t("login")}
          </h1>
        </div>
        <Field label={t("email")}>
          <Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label={t("password")}>
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </Field>
        {err && (
          <p role="alert" className="rounded-md border border-critical/40 bg-critical-bg px-3 py-2 text-sm text-critical">
            {err}
          </p>
        )}
        <Button variant="primary" type="submit" disabled={busy}>
          {busy ? t("loading") : t("signIn")}
        </Button>
        <p className="text-xs text-fg-muted">
          {t("demoAccounts")} : <span className="num">admin@pv.local / admin1234</span> · <span className="num">viewer@pv.local / viewer1234</span>
        </p>
      </form>
    </div>
  );
}
