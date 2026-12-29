import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { useUi } from "./store";

export interface Device {
  id: string;
  site_id: string;
  name: string;
  fw: string | null;
  online: boolean;
  last_seen: string | null;
}

/** Devices list; selects the first device automatically when none is chosen yet. */
export function useDevices() {
  const q = useQuery({ queryKey: ["devices"], queryFn: () => api<Device[]>("/devices"), refetchInterval: 15000 });
  const { deviceId, setDevice } = useUi();
  useEffect(() => {
    if (q.data?.length && (!deviceId || !q.data.some((d) => d.id === deviceId))) setDevice(q.data[0]!.id);
  }, [q.data, deviceId, setDevice]);
  return { ...q, deviceId: q.data?.some((d) => d.id === deviceId) ? deviceId : null };
}
