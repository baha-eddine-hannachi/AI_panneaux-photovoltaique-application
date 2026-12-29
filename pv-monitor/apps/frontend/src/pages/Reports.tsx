import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Download, Eye, FileText } from "lucide-react";
import { api, blobUrl, download } from "../lib/api";
import { useAuth } from "../lib/store";
import { useDevices } from "../lib/hooks";
import { useT } from "../lib/i18n";
import { dateTime, num, toLocalInput } from "../lib/format";
import { Badge, Button, Card, Drawer, Empty, ErrorBox, Field, Input, Select, Skeleton } from "../components/ui";

interface Report {
  id: number;
  device_id: string;
  kind: string;
  lang: string;
  period_from: string;
  period_to: string;
  size_bytes: number;
  created_at: string;
  created_by: string;
}

export default function ReportsPage() {
  const t = useT(),
    qc = useQueryClient();
  const isAdmin = useAuth((s) => s.user?.role === "admin");
  const { deviceId, data: devices } = useDevices();
  const [dev, setDev] = useState(""),
    [kind, setKind] = useState("daily"),
    [lang, setLang] = useState("fr");
  const [from, setFrom] = useState(() => toLocalInput(new Date(Date.now() - 6 * 3600_000))),
    [to, setTo] = useState(() => toLocalInput(new Date()));
  const [preview, setPreview] = useState<{ id: number; url: string } | null>(null);
  useEffect(() => {
    if (!dev && deviceId) setDev(deviceId);
  }, [deviceId, dev]);
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview.url);
    },
    [preview],
  );

  const list = useQuery({ queryKey: ["reports"], queryFn: () => api<Report[]>("/reports") });
  const gen = useMutation({
    mutationFn: () =>
      api<Report>("/reports", {
        method: "POST",
        json: { deviceId: dev, kind, lang, ...(kind === "custom" ? { from: new Date(from).toISOString(), to: new Date(to).toISOString() } : {}) },
      }),
    onSuccess: (r) => {
      toast.success(`Rapport #${r.id} généré`);
      void qc.invalidateQueries({ queryKey: ["reports"] });
      void openPreview(r.id);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : t("error")),
  });
  const openPreview = async (id: number) => {
    try {
      setPreview({ id, url: await blobUrl(`/reports/${id}/download`) });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("error"));
    }
  };

  return (
    <div className="grid gap-4">
      <h1 className="text-lg font-semibold">{t("reports")}</h1>
      <Card title={t("generate")}>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            gen.mutate();
          }}
        >
          <Field label={t("device")}>
            <Select value={dev} onChange={(e) => setDev(e.target.value)} required>
              {devices?.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.id}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("kind")}>
            <Select value={kind} onChange={(e) => setKind(e.target.value)}>
              {(["daily", "weekly", "monthly", "custom"] as const).map((k) => (
                <option key={k} value={k}>
                  {t(k)}
                </option>
              ))}
            </Select>
          </Field>
          {kind === "custom" && (
            <>
              <Field label={t("from")}>
                <Input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
              </Field>
              <Field label={t("to")}>
                <Input type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} />
              </Field>
            </>
          )}
          <Field label={t("language")}>
            <Select value={lang} onChange={(e) => setLang(e.target.value)}>
              <option value="fr">Français</option>
              <option value="en">English</option>
            </Select>
          </Field>
          <Button type="submit" variant="primary" disabled={!isAdmin || !dev || gen.isPending}>
            <FileText className="h-4 w-4" aria-hidden />
            {gen.isPending ? t("generating") : t("generate")}
          </Button>
          {!isAdmin && <span className="text-xs text-fg-muted">{t("readOnly")}</span>}
        </form>
      </Card>
      {list.error && <ErrorBox error={list.error} onRetry={() => list.refetch()} />}
      <Card bodyClass="p-0">
        {list.isLoading ? (
          <div className="grid gap-2 p-4">
            {[0, 1, 2].map((k) => (
              <Skeleton key={k} className="h-9" />
            ))}
          </div>
        ) : !list.data?.length ? (
          <Empty />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase tracking-wide text-fg-muted">
                <tr className="border-b border-border">
                  {["#", t("device"), t("kind"), t("from"), t("to"), t("createdAt"), t("size"), ""].map((h, k) => (
                    <th key={k} scope="col" className="px-4 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {list.data.map((r) => (
                  <tr key={r.id} className="hover:bg-muted/50">
                    <td className="num px-4 py-2 text-xs">{r.id}</td>
                    <td className="num px-4 py-2 text-xs">{r.device_id}</td>
                    <td className="px-4 py-2">
                      <Badge tone="info">
                        {t(r.kind as "daily")} · {r.lang.toUpperCase()}
                      </Badge>
                    </td>
                    <td className="num px-4 py-2 text-xs">{dateTime(r.period_from)}</td>
                    <td className="num px-4 py-2 text-xs">{dateTime(r.period_to)}</td>
                    <td className="num px-4 py-2 text-xs">
                      {dateTime(r.created_at)}
                      <div className="text-fg-muted">{r.created_by}</div>
                    </td>
                    <td className="num px-4 py-2 text-xs">{num(r.size_bytes / 1024, 0)} Ko</td>
                    <td className="whitespace-nowrap px-4 py-2 text-right">
                      <Button size="sm" variant="ghost" onClick={() => void openPreview(r.id)}>
                        <Eye className="h-3.5 w-3.5" aria-hidden />
                        {t("preview")}
                      </Button>
                      <Button size="sm" onClick={() => void download(`/reports/${r.id}/download`, `rapport-${r.device_id}-${r.id}.pdf`)}>
                        <Download className="h-3.5 w-3.5" aria-hidden />
                        {t("download")}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Drawer open={!!preview} onOpenChange={(o) => !o && setPreview(null)} title={`${t("preview")} · #${preview?.id ?? ""}`} width="max-w-4xl">
        {preview && <iframe src={preview.url} title={`Rapport ${preview.id}`} className="h-[80vh] w-full rounded-md border border-border bg-white" />}
      </Drawer>
    </div>
  );
}
