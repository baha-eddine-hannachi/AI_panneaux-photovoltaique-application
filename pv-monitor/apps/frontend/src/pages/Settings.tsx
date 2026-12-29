import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Save, Send, UserPlus } from "lucide-react";
import { Thresholds, type Thresholds as Th } from "@pv/shared";
import { api } from "../lib/api";
import { useAuth, useUi } from "../lib/store";
import { useDevices } from "../lib/hooks";
import { useT } from "../lib/i18n";
import { Badge, Button, Card, ErrorBox, Field, Input, Segmented, Select, Skeleton } from "../components/ui";

const FIELDS: { key: keyof Th; label: string; unit: string; step?: number }[] = [
  { key: "v_max", label: "Tension maximale", unit: "V" },
  { key: "i_max", label: "Courant maximal", unit: "A" },
  { key: "t_max", label: "Température maximale", unit: "°C" },
  { key: "p_drop_pct", label: "Chute de puissance brutale", unit: "%" },
  { key: "p_drop_window_s", label: "… en moins de", unit: "s" },
  { key: "residual_rel", label: "Seuil d’écart relatif (anomalie)", unit: "fraction", step: 0.01 },
  { key: "confidence_min", label: "Confiance minimale du modèle", unit: "0–1", step: 0.05 },
  { key: "offline_after_s", label: "Hors ligne après", unit: "s" },
  { key: "reminder_s", label: "Rappel d’un incident actif", unit: "s" },
  { key: "stuck_samples", label: "Capteur figé après", unit: "mesures" },
  { key: "escalate_after_min", label: "Re-notifier si non acquitté", unit: "min" },
  { key: "p_nominal_w", label: "Puissance nominale du panneau", unit: "W" },
  { key: "panel_area_m2", label: "Surface du panneau", unit: "m²", step: 0.01 },
];

export default function SettingsPage() {
  const t = useT(),
    qc = useQueryClient();
  const isAdmin = useAuth((s) => s.user?.role === "admin");
  const { theme, setTheme, lang, setLang } = useUi();
  const { deviceId } = useDevices();
  const th = useQuery({ queryKey: ["thresholds"], queryFn: () => api<Th>("/settings/thresholds") });
  const status = useQuery({ queryKey: ["status"], queryFn: () => api<Record<string, any>>("/system/status"), refetchInterval: 5000 }); // eslint-disable-line @typescript-eslint/no-explicit-any
  const users = useQuery({ queryKey: ["users"], enabled: isAdmin, queryFn: () => api<{ id: number; email: string; role: string }[]>("/users") });
  const [form, setForm] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    if (th.data) setForm(Object.fromEntries(Object.entries(th.data).map(([k, v]) => [k, String(v)])));
  }, [th.data]);

  const save = useMutation({
    mutationFn: (v: Th) => api<Th>("/settings/thresholds", { method: "PUT", json: v }),
    onSuccess: () => {
      toast.success(t("saved"));
      void qc.invalidateQueries({ queryKey: ["thresholds"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : t("error")),
  });
  const submit = () => {
    const parsed = Thresholds.safeParse(Object.fromEntries(Object.entries(form).map(([k, v]) => [k, Number(v)])));
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])));
      return;
    }
    setErrors({});
    save.mutate(parsed.data);
  };
  const [interval, setIntervalS] = useState("1");
  const cmd = useMutation({
    mutationFn: () => api<{ sent: boolean }>(`/devices/${deviceId}/cmd`, { method: "POST", json: { command: "set_interval", value: Number(interval) } }),
    onSuccess: (r) => (r.sent ? toast.success("Commande envoyée") : toast.error("Broker MQTT non connecté : commande non envoyée")),
    onError: (e) => toast.error(e instanceof Error ? e.message : t("error")),
  });
  const [nu, setNu] = useState({ email: "", password: "", role: "viewer" });
  const addUser = useMutation({
    mutationFn: () => api("/users", { method: "POST", json: nu }),
    onSuccess: () => {
      toast.success("Utilisateur créé");
      setNu({ email: "", password: "", role: "viewer" });
      void qc.invalidateQueries({ queryKey: ["users"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : t("error")),
  });
  const s = status.data;

  return (
    <div className="grid gap-4">
      <h1 className="text-lg font-semibold">{t("settings")}</h1>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card
          title={t("thresholds")}
          actions={
            isAdmin ? (
              <Button size="sm" variant="primary" onClick={submit} disabled={save.isPending}>
                <Save className="h-3.5 w-3.5" aria-hidden />
                {t("save")}
              </Button>
            ) : (
              <span className="text-xs text-fg-muted">{t("readOnly")}</span>
            )
          }
        >
          {th.isLoading ? (
            <Skeleton className="h-64" />
          ) : th.error ? (
            <ErrorBox error={th.error} onRetry={() => th.refetch()} />
          ) : (
            <form
              className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              {FIELDS.map((f) => (
                <Field key={f.key} label={`${f.label} (${f.unit})`} hint={errors[f.key]}>
                  <Input
                    type="number"
                    step={f.step ?? 1}
                    value={form[f.key] ?? ""}
                    disabled={!isAdmin}
                    aria-invalid={!!errors[f.key]}
                    className={errors[f.key] ? "border-critical" : ""}
                    onChange={(e) => setForm((x) => ({ ...x, [f.key]: e.target.value }))}
                  />
                </Field>
              ))}
            </form>
          )}
        </Card>
        <div className="grid content-start gap-4">
          <Card title={t("system")}>
            {!s ? (
              <Skeleton className="h-28" />
            ) : (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                <dt className="text-fg-muted">MQTT</dt>
                <dd>
                  <Badge tone={s.mqtt?.connected ? "normal" : "critical"}>{s.mqtt?.connected ? "connecté" : "déconnecté"}</Badge>{" "}
                  <span className="num text-xs text-fg-muted">{s.mqtt?.url}</span>
                </dd>
                <dt className="text-fg-muted">Service ML</dt>
                <dd>
                  <Badge tone={s.ml?.breaker === "closed" ? "normal" : "critical"}>circuit {s.ml?.breaker}</Badge>
                </dd>
                <dt className="text-fg-muted">Journal</dt>
                <dd>
                  <Badge tone={s.audit?.db_down ? "critical" : "normal"}>{s.audit?.db_down ? "tampon fichier" : "base OK"}</Badge>{" "}
                  <span className="num text-xs text-fg-muted">{s.audit?.written} écrits</span>
                </dd>
                <dt className="text-fg-muted">TimescaleDB</dt>
                <dd className="text-xs">{s.timescaledb ? "activé" : "non installé (PostgreSQL simple)"}</dd>
                <dt className="text-fg-muted">Clients WS</dt>
                <dd className="num text-xs">{s.ws_clients}</dd>
                <dt className="text-fg-muted">Uptime</dt>
                <dd className="num text-xs">{s.uptime_s} s</dd>
              </dl>
            )}
          </Card>
          <Card title={t("deviceConfig")}>
            <form
              className="flex items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                cmd.mutate();
              }}
            >
              <Field label={`${t("interval")} · ${deviceId ?? "—"}`}>
                <Input type="number" min={1} max={3600} value={interval} onChange={(e) => setIntervalS(e.target.value)} disabled={!isAdmin} />
              </Field>
              <Button type="submit" disabled={!isAdmin || !deviceId || cmd.isPending}>
                <Send className="h-4 w-4" aria-hidden />
                {t("send")}
              </Button>
            </form>
          </Card>
          <Card title={t("theme")}>
            <div className="flex flex-wrap gap-3">
              <Segmented
                label={t("theme")}
                value={theme}
                onChange={setTheme}
                options={[
                  { value: "dark", label: t("dark") },
                  { value: "light", label: t("light") },
                ]}
              />
              <Segmented
                label={t("language")}
                value={lang}
                onChange={setLang}
                options={[
                  { value: "fr", label: "FR" },
                  { value: "en", label: "EN" },
                ]}
              />
            </div>
          </Card>
        </div>
      </div>
      {isAdmin && (
        <Card title={t("users")}>
          <ul className="mb-3 divide-y divide-border text-sm">
            {users.data?.map((u) => (
              <li key={u.id} className="flex items-center justify-between py-2">
                <span className="num">{u.email}</span>
                <Badge tone={u.role === "admin" ? "info" : "offline"}>{u.role}</Badge>
              </li>
            ))}
          </ul>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              addUser.mutate();
            }}
          >
            <Field label={t("email")}>
              <Input type="email" required value={nu.email} onChange={(e) => setNu({ ...nu, email: e.target.value })} />
            </Field>
            <Field label={t("password")} hint="8 caractères minimum">
              <Input type="password" required minLength={8} value={nu.password} onChange={(e) => setNu({ ...nu, password: e.target.value })} />
            </Field>
            <Field label={t("role")}>
              <Select value={nu.role} onChange={(e) => setNu({ ...nu, role: e.target.value })}>
                <option value="viewer">viewer</option>
                <option value="admin">admin</option>
              </Select>
            </Field>
            <Button type="submit" disabled={addUser.isPending}>
              <UserPlus className="h-4 w-4" aria-hidden />
              {t("addUser")}
            </Button>
          </form>
        </Card>
      )}
    </div>
  );
}
