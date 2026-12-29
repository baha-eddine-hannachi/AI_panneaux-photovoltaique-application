import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, CheckCheck } from "lucide-react";
import type { AlertRow } from "@pv/shared";
import { api, qs } from "../lib/api";
import { useAuth, useLive } from "../lib/store";
import { useDevices } from "../lib/hooks";
import { useT, type Key } from "../lib/i18n";
import { dateTime, duration } from "../lib/format";
import { LEVEL_META, type Tone } from "../lib/status";
import { Badge, Button, Card, Empty, ErrorBox, Segmented, Select, Skeleton } from "../components/ui";

const STATUS_TONE: Record<AlertRow["status"], Tone> = { open: "critical", ack: "warning", resolved: "normal" };

export default function AlertsPage() {
  const t = useT(),
    qc = useQueryClient();
  const isAdmin = useAuth((s) => s.user?.role === "admin");
  const version = useLive((s) => s.alertsVersion);
  const { data: devices } = useDevices();
  const [status, setStatus] = useState<"active" | "open" | "ack" | "resolved" | "all">("active");
  const [device, setDevice] = useState("");
  const [view, setView] = useState<"table" | "timeline">("table");
  const key = ["alerts", status, device, version];
  const q = useQuery({
    queryKey: key,
    queryFn: () => api<AlertRow[]>(`/alerts${qs({ status: status === "all" ? undefined : status, deviceId: device || undefined })}`),
  });

  // Optimistic acknowledge / resolve: the row changes at once, and rolls back on error.
  const mut = useMutation({
    mutationFn: ({ id, action }: { id: number; action: "ack" | "resolve" }) => api<AlertRow>(`/alerts/${id}`, { method: "PATCH", json: { action } }),
    onMutate: async ({ id, action }) => {
      await qc.cancelQueries({ queryKey: key });
      const before = qc.getQueryData<AlertRow[]>(key);
      qc.setQueryData<AlertRow[]>(key, (rows) => rows?.map((r) => (r.id === id ? { ...r, status: action === "ack" ? "ack" : "resolved" } : r)));
      return { before };
    },
    onError: (e, _v, ctx) => {
      qc.setQueryData(key, ctx?.before);
      toast.error(e instanceof Error ? e.message : t("error"));
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["alerts"] }),
  });

  const rows = useMemo(() => q.data ?? [], [q.data]);
  const timeline = useMemo(() => {
    if (!rows.length) return null;
    const t0 = Math.min(...rows.map((r) => Date.parse(r.opened_at))),
      t1 = Math.max(Date.now(), ...rows.map((r) => Date.parse(r.resolved_at ?? new Date().toISOString())));
    return { t0, span: Math.max(1, t1 - t0) };
  }, [rows]);

  return (
    <div className="grid gap-4">
      <h1 className="text-lg font-semibold">{t("alerts")}</h1>
      <Card>
        <div className="flex flex-wrap items-center gap-3">
          <Segmented
            label={t("status")}
            value={status}
            onChange={setStatus}
            options={(["active", "open", "ack", "resolved", "all"] as const).map((v) => ({ value: v, label: t(v as Key) }))}
          />
          <Select value={device} onChange={(e) => setDevice(e.target.value)} aria-label={t("device")}>
            <option value="">{t("all")}</option>
            {devices?.map((d) => (
              <option key={d.id} value={d.id}>
                {d.id}
              </option>
            ))}
          </Select>
          <div className="ml-auto">
            <Segmented
              label="Vue"
              value={view}
              onChange={setView}
              options={[
                { value: "table", label: t("table") },
                { value: "timeline", label: t("timeline") },
              ]}
            />
          </div>
        </div>
      </Card>
      {q.error && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      <Card bodyClass="p-0">
        {q.isLoading ? (
          <div className="grid gap-2 p-4">
            {[0, 1, 2, 3].map((k) => (
              <Skeleton key={k} className="h-9" />
            ))}
          </div>
        ) : !rows.length ? (
          <Empty />
        ) : view === "table" ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 bg-card text-xs uppercase tracking-wide text-fg-muted">
                <tr className="border-b border-border">
                  {[t("severity"), t("type"), t("device"), "Message", t("openedAt"), t("status"), ""].map((h, k) => (
                    <th key={k} scope="col" className="px-4 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((a) => {
                  const lv = LEVEL_META[a.severity];
                  return (
                    <tr key={a.id} className="hover:bg-muted/50">
                      <td className="px-4 py-2">
                        <Badge tone={lv.tone} icon={lv.icon}>
                          {a.severity}
                        </Badge>
                      </td>
                      <td className="num px-4 py-2 text-xs">{a.type}</td>
                      <td className="num px-4 py-2 text-xs">{a.device_id ?? "—"}</td>
                      <td className="max-w-80 truncate px-4 py-2" title={a.message}>
                        {a.message}
                      </td>
                      <td className="num whitespace-nowrap px-4 py-2 text-xs">{dateTime(a.opened_at)}</td>
                      <td className="px-4 py-2">
                        <Badge tone={STATUS_TONE[a.status]}>{t(a.status)}</Badge>
                        {(a.ack_by || a.resolved_by) && (
                          <div className="mt-0.5 text-xs text-fg-muted">
                            {t("by")} {a.resolved_by ?? a.ack_by}
                          </div>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2 text-right">
                        {isAdmin && a.status === "open" && (
                          <Button size="sm" onClick={() => mut.mutate({ id: a.id, action: "ack" })}>
                            <Check className="h-3.5 w-3.5" aria-hidden />
                            {t("acknowledge")}
                          </Button>
                        )}
                        {isAdmin && a.status !== "resolved" && (
                          <Button size="sm" variant="ghost" className="ml-1" onClick={() => mut.mutate({ id: a.id, action: "resolve" })}>
                            <CheckCheck className="h-3.5 w-3.5" aria-hidden />
                            {t("resolve")}
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!isAdmin && <p className="px-4 py-2 text-xs text-fg-muted">{t("readOnly")}</p>}
          </div>
        ) : (
          <ol className="grid gap-1.5 p-4" aria-label={t("timeline")}>
            {rows.map((a) => {
              const s = Date.parse(a.opened_at),
                e = Date.parse(a.resolved_at ?? new Date().toISOString());
              const left = ((s - timeline!.t0) / timeline!.span) * 100,
                width = Math.max(0.6, ((e - s) / timeline!.span) * 100),
                lv = LEVEL_META[a.severity];
              return (
                <li key={a.id} className="grid grid-cols-[14rem_1fr] items-center gap-3 text-xs">
                  <span className="num truncate" title={a.type}>
                    {a.type}
                  </span>
                  <div className="relative h-6 rounded bg-bg">
                    <div
                      className={`absolute inset-y-1 rounded ${lv.tone === "critical" ? "bg-critical" : lv.tone === "warning" ? "bg-warning" : "bg-info"}`}
                      style={{ left: `${left}%`, width: `${width}%` }}
                    />
                    <span className="num absolute inset-y-0 right-1 flex items-center text-fg-muted">
                      {a.resolved_at ? duration((e - s) / 1000) : `${duration((e - s) / 1000)} (${t("ongoing")})`}
                    </span>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </Card>
    </div>
  );
}
