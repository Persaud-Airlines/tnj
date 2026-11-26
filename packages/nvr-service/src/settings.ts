import { z } from 'zod';
import type { Db } from './db/index.js';
import { isValidTimeZone, systemTimeZone } from './time/tz.js';
import { DEFAULT_SEGMENT_SECONDS, MAX_RETENTION_DAYS, MAX_SEGMENT_SECONDS, MIN_RETENTION_DAYS, MIN_SEGMENT_SECONDS } from './util/constants.js';

export const GeneralSettings = z.object({
  timezone: z.string().refine(isValidTimeZone, 'Unknown IANA timezone'),
  hour12: z.boolean(),
  timestampPosition: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right']),
  showTimezoneName: z.boolean(),
});

export const StorageSettings = z.object({
  root: z.string().min(1),
  /** Warn (and notify) when free space falls below this many GB. */
  warnFreeGB: z.number().min(1).max(100000),
  /** At or below this free space, the low-space policy is applied. */
  minFreeGB: z.number().min(0.5).max(100000),
  lowSpacePolicy: z.enum(['delete-oldest', 'stop-recording']),
});

export const NetworkSettings = z.object({
  /** HTTPS listener on the LAN (needed for phones and other computers). Off by default. */
  lanEnabled: z.boolean(),
  lanBindAddress: z.string(),
  /** Extra DNS names the NVR is reached by (VPN name, relay), added to the TLS cert and Host allowlist. */
  extraHostnames: z.array(z.string().max(253)).max(20),
  /** Permit administrative changes from non-loopback connections. Off by default. */
  remoteAdmin: z.boolean(),
});

export const RecordingDefaults = z.object({
  segmentSeconds: z.number().int().min(MIN_SEGMENT_SECONDS).max(MAX_SEGMENT_SECONDS),
  retentionDays: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS),
});

export const RelaySettings = z.object({
  enabled: z.boolean(),
  url: z.string(),
  nvrId: z.string(),
});

export const SettingsSchema = z.object({
  setupCompleted: z.boolean(),
  general: GeneralSettings,
  storage: StorageSettings,
  network: NetworkSettings,
  recording: RecordingDefaults,
  relay: RelaySettings,
});
export type Settings = z.infer<typeof SettingsSchema>;
export type SettingsKey = keyof Settings;

export function defaultSettings(defaultStorageDir: string): Settings {
  return {
    setupCompleted: false,
    general: { timezone: systemTimeZone(), hour12: false, timestampPosition: 'top-left', showTimezoneName: true },
    storage: { root: defaultStorageDir, warnFreeGB: 50, minFreeGB: 10, lowSpacePolicy: 'delete-oldest' },
    network: { lanEnabled: false, lanBindAddress: '0.0.0.0', extraHostnames: [], remoteAdmin: false },
    recording: { segmentSeconds: DEFAULT_SEGMENT_SECONDS, retentionDays: MAX_RETENTION_DAYS },
    relay: { enabled: false, url: '', nvrId: '' },
  };
}

export class SettingsStore {
  private cache: Settings;
  private listeners = new Set<(s: Settings, changed: SettingsKey) => void>();

  constructor(private readonly db: Db, defaults: Settings) {
    const rows = db.all<{ key: string; value: string }>('SELECT key, value FROM settings');
    const merged: Record<string, unknown> = { ...defaults };
    for (const r of rows) {
      try {
        const v = JSON.parse(r.value) as unknown;
        const d = (defaults as Record<string, unknown>)[r.key];
        merged[r.key] = d && typeof d === 'object' && !Array.isArray(d) ? { ...d, ...(v as object) } : v;
      } catch {
        /* ignore corrupt row, default wins */
      }
    }
    this.cache = SettingsSchema.parse(merged);
  }

  get(): Settings {
    return structuredClone(this.cache);
  }

  set<K extends SettingsKey>(key: K, value: Settings[K]): Settings {
    const next = SettingsSchema.parse({ ...this.cache, [key]: value });
    this.db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(next[key]));
    this.cache = next;
    for (const l of this.listeners) l(this.get(), key);
    return this.get();
  }

  onChange(fn: (s: Settings, changed: SettingsKey) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
