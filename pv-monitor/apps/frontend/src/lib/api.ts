import { useAuth } from "./store";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

let refreshing: Promise<boolean> | null = null;
async function refresh(): Promise<boolean> {
  const rt = useAuth.getState().refresh;
  if (!rt) return false;
  refreshing ??= fetch("/api/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: rt }) })
    .then(async (r) => {
      if (!r.ok) return false;
      const j = await r.json();
      useAuth.getState().setSession(j.access_token, j.refresh_token, j.user);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

/** Fetch wrapper: bearer token, one transparent refresh on 401, consistent error object. */
export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown; raw?: boolean } = {}, retried = false): Promise<T> {
  const headers = new Headers(init.headers);
  const token = useAuth.getState().access;
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  const res = await fetch(`/api/v1${path}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  if (res.status === 401 && !retried && !path.startsWith("/auth/")) {
    if (await refresh()) return api<T>(path, init, true);
    useAuth.getState().clear();
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body?.error?.code ?? "http_error", body?.error?.message ?? res.statusText, body?.error?.details);
  }
  if (init.raw) return res as unknown as T;
  return (res.headers.get("content-type") ?? "").includes("json") ? res.json() : (res.text() as unknown as T);
}

export const qs = (o: Record<string, string | number | boolean | null | undefined>) =>
  "?" +
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");

/** Downloads a protected file (CSV, JSON, PDF) through fetch so the token stays out of the URL. */
export async function download(path: string, filename: string) {
  const res = await api<Response>(path, { raw: true });
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
export async function blobUrl(path: string) {
  const res = await api<Response>(path, { raw: true });
  return URL.createObjectURL(await res.blob());
}
