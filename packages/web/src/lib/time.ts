/** Display helpers. All data is UTC epoch ms; formatting uses the user's chosen IANA zone. */
const cache = new Map<string, Intl.DateTimeFormat>();
function fmt(key: string, make: () => Intl.DateTimeFormat): Intl.DateTimeFormat {
  let f = cache.get(key);
  if (!f) { f = make(); cache.set(key, f); }
  return f;
}

export interface TimePrefs { timezone: string; hour12: boolean; showTimezoneName?: boolean }

export function formatDateTime(ms: number, p: TimePrefs, withSeconds = true): string {
  return fmt(`dt|${p.timezone}|${p.hour12}|${withSeconds}|${p.showTimezoneName}`, () => new Intl.DateTimeFormat('en-CA', {
    timeZone: p.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: withSeconds ? '2-digit' : undefined, hour12: p.hour12, timeZoneName: p.showTimezoneName ? 'short' : undefined,
  })).format(new Date(ms)).replace(',', '');
}

export function formatTime(ms: number, p: TimePrefs, withSeconds = true): string {
  return fmt(`t|${p.timezone}|${p.hour12}|${withSeconds}`, () => new Intl.DateTimeFormat('en-US', {
    timeZone: p.timezone, hour: '2-digit', minute: '2-digit', second: withSeconds ? '2-digit' : undefined, hour12: p.hour12,
  })).format(new Date(ms));
}

export function zoneAbbrev(ms: number, tz: string): string {
  return fmt(`z|${tz}`, () => new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }))
    .formatToParts(new Date(ms)).find((x) => x.type === 'timeZoneName')?.value ?? '';
}

export function localParts(ms: number, tz: string) {
  const parts: Record<string, string> = {};
  for (const x of fmt(`p|${tz}`, () => new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })).formatToParts(new Date(ms))) parts[x.type] = x.value;
  return { y: +parts.year!, mo: +parts.month!, d: +parts.day!, h: +parts.hour! % 24, mi: +parts.minute!, s: +parts.second! };
}

export function offsetMinutes(ms: number, tz: string): number {
  const p = localParts(Math.floor(ms / 1000) * 1000, tz);
  return Math.round((Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000) / 60000);
}

/**
 * Convert a wall-clock time in `tz` to UTC ms. For times repeated by a DST
 * fall-back the earlier instant is returned; for times skipped by
 * spring-forward the time is shifted forward by the gap (like most clocks).
 */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const offsets = new Set([offsetMinutes(guess - 86_400_000, tz), offsetMinutes(guess, tz), offsetMinutes(guess + 86_400_000, tz)]);
  const candidates = [...offsets].map((o) => guess - o * 60000);
  const valid = candidates.filter((t) => { const p = localParts(t, tz); return p.h === h && p.mi === mi && p.d === d; });
  return valid.length ? Math.min(...valid) : Math.max(...candidates);
}

/** Start of the local day (in tz) containing ms. */
export function startOfLocalDay(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return zonedToUtc(p.y, p.mo, p.d, 0, 0, 0, tz);
}

export function addLocalDays(dayStart: number, n: number, tz: string): number {
  const p = localParts(dayStart + 12 * 3600_000, tz);
  const dt = new Date(Date.UTC(p.y, p.mo - 1, p.d + n));
  return zonedToUtc(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), 0, 0, 0, tz);
}

/** yyyy-mm-dd for <input type=date>. */
export function toDateInput(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

export function fromDateInput(v: string, tz: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return m ? zonedToUtc(+m[1]!, +m[2]!, +m[3]!, 0, 0, 0, tz) : null;
}

/** "HH:MM:SS" (local, in tz) → UTC ms on the local day starting at dayStart. */
export function timeOnDay(dayStart: number, hhmmss: string, tz: string): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(hhmmss);
  if (!m) return null;
  const p = localParts(dayStart + 12 * 3600_000, tz);
  return zonedToUtc(p.y, p.mo, p.d, +m[1]!, +m[2]!, +(m[3] ?? 0), tz);
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i >= 3 ? 1 : 0)} ${u[i]}`;
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

export function ago(ms: number | null, now = Date.now()): string {
  if (!ms) return 'never';
  const d = now - ms;
  if (d < 5000) return 'just now';
  return `${formatDuration(d)} ago`;
}

/** IANA zone list for pickers; always includes UTC and the currently selected zone. */
export function timezoneOptions(current: string, list?: string[]): string[] {
  const base = list ?? (typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []);
  return [...new Set([current, 'UTC', ...base].filter(Boolean))].sort((a, b) => (a === 'UTC' ? -1 : b === 'UTC' ? 1 : a.localeCompare(b)));
}
