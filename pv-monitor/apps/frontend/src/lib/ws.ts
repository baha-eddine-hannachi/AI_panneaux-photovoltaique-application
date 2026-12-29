import { useEffect } from "react";
import type { WsEvent } from "@pv/shared";
import { toast } from "sonner";
import { useAuth, useLive, useUi } from "./store";
import { dict } from "./i18n";

/** Connects the realtime WebSocket with exponential back-off and feeds the live store. */
export function useRealtime() {
  const token = useAuth((s) => s.access);
  useEffect(() => {
    if (!token) return;
    let ws: WebSocket | null = null,
      stop = false,
      delay = 1000,
      timer: number | undefined;
    const live = useLive.getState();
    const connect = () => {
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(useAuth.getState().access ?? "")}`);
      ws.onopen = () => {
        delay = 1000;
        live.setConnected(true);
      };
      ws.onclose = () => {
        live.setConnected(false);
        if (!stop) timer = window.setTimeout(connect, (delay = Math.min(delay * 2, 15000)));
      };
      ws.onmessage = (m) => {
        const e = JSON.parse(m.data) as WsEvent;
        switch (e.type) {
          case "telemetry":
            live.pushTelemetry(e.data);
            break;
          case "prediction":
            live.pushPrediction(e.data);
            break;
          case "device_status":
            live.setOnline(e.data.device_id, e.data.online);
            break;
          case "log":
            live.pushCritical(e.data);
            break;
          case "alert":
            live.pushAlert(e.data);
            if (e.data.status === "open" && (e.data.severity === "error" || e.data.severity === "fatal")) {
              const t = dict[useUi.getState().lang];
              toast.error(`${t.newCritical} : ${e.data.message}`, { description: `${e.data.type} · ${e.data.device_id ?? ""}` });
              beep();
            }
            break;
        }
      };
    };
    connect();
    return () => {
      stop = true;
      window.clearTimeout(timer);
      ws?.close();
    };
  }, [token]);
}

let ctx: AudioContext | null = null;
function beep() {
  try {
    ctx ??= new AudioContext();
    const o = ctx.createOscillator(),
      g = ctx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.06, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.26);
  } catch {
    /* audio not allowed before a user gesture */
  }
}
