import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { get } from './api';
import type { Alert, Camera, CameraStatus } from './types';

interface LiveState {
  cameras: Camera[];
  max: number;
  statuses: Record<number, CameraStatus>;
  alerts: Alert[];
  connected: boolean;
  reloadCameras(): Promise<void>;
  error: string | null;
}

const Ctx = createContext<LiveState | null>(null);

/** Desktop/system notifications for new warnings (Windows toasts in the desktop app). */
const seenAlerts = new Map<number, number>();
let notifyPrimed = false;
function notifyNew(list: Alert[]): void {
  if (typeof Notification === 'undefined') return;
  const isDesktop = navigator.userAgent.includes('Electron');
  if (Notification.permission === 'default' && isDesktop) void Notification.requestPermission();
  for (const a of list) {
    const prev = seenAlerts.get(a.id);
    seenAlerts.set(a.id, a.updatedAt);
    // Do not replay alerts that were already open when the page loaded.
    if (!notifyPrimed || prev !== undefined || a.level === 'info' || a.acknowledgedAt) continue;
    if (Notification.permission === 'granted') new Notification('DE-TECH-TIVE Fleet Tracker', { body: a.message, tag: `ft-alert-${a.id}` });
  }
  notifyPrimed = true;
}

/**
 * Keeps camera list + live status in sync via Server-Sent Events. If the
 * event stream drops, it reconnects with backoff and shows a connection
 * warning instead of stale "online" badges.
 */
export function LiveProvider({ children }: { children: ReactNode }) {
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [max, setMax] = useState(16);
  const [statuses, setStatuses] = useState<Record<number, CameraStatus>>({});
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retry = useRef(1000);

  const reloadCameras = useCallback(async () => {
    try {
      const r = await get<{ max: number; cameras: Camera[] }>('/api/cameras');
      setCameras(r.cameras);
      setMax(r.max);
      setStatuses((prev) => {
        const next = { ...prev };
        for (const c of r.cameras) if (c.status) next[c.id] = c.status;
        return next;
      });
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void reloadCameras();
    let es: EventSource | null = null;
    let timer: number | undefined;
    let closed = false;
    const open = () => {
      es = new EventSource('/api/events/stream');
      es.addEventListener('hello', () => { setConnected(true); retry.current = 1000; void reloadCameras(); });
      es.addEventListener('status', (ev) => {
        const st = JSON.parse((ev as MessageEvent).data) as CameraStatus;
        setStatuses((prev) => ({ ...prev, [st.cameraId]: st }));
      });
      es.addEventListener('alerts', (ev) => {
        const list = JSON.parse((ev as MessageEvent).data) as Alert[];
        notifyNew(list);
        setAlerts(list);
      });
      es.onerror = () => {
        setConnected(false);
        es?.close();
        if (!closed) timer = window.setTimeout(open, (retry.current = Math.min(retry.current * 2, 30000)));
      };
    };
    open();
    return () => { closed = true; es?.close(); window.clearTimeout(timer); };
  }, [reloadCameras]);

  return <Ctx.Provider value={{ cameras, max, statuses, alerts, connected, reloadCameras, error }}>{children}</Ctx.Provider>;
}

export function useLive(): LiveState {
  const c = useContext(Ctx);
  if (!c) throw new Error('LiveProvider missing');
  return c;
}
