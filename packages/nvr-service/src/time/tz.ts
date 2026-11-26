/**
 * Timezone helpers. Everything is stored as UTC epoch ms; these functions
 * convert for display, schedules and export overlays, correctly handling
 * daylight-saving transitions via the IANA database bundled with Node (ICU).
 */
const dtfCache = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface LocalParts {
  year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number;
}

export function localParts(tz: string, epochMs: number): LocalParts {
  const p: Record<string, string> = {};
  for (const part of partsFormatter(tz).formatToParts(new Date(epochMs))) p[part.type] = part.value;
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: Number(p.hour) % 24, minute: Number(p.minute), second: Number(p.second),
    weekday: WEEKDAYS[p.weekday ?? 'Sun'] ?? 0,
  };
}

/** Offset of local time from UTC in minutes at the given instant (e.g. +60 for CET). */
export function offsetMinutes(tz: string, epochMs: number): number {
  const ms = Math.floor(epochMs / 1000) * 1000;
  const p = localParts(tz, ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - ms) / 60000);
}

/** Instants in [start, end) where the UTC offset changes, with the new offset. */
export function offsetTransitions(tz: string, start: number, end: number): { at: number; offset: number }[] {
  const out: { at: number; offset: number }[] = [];
  const step = 3600_000;
  let prevT = start;
  let prevOff = offsetMinutes(tz, start);
  for (let t = start + step; ; t += step) {
    const tt = Math.min(t, end);
    const off = offsetMinutes(tz, tt);
    if (off !== prevOff) {
      // binary search to 1-second precision
      let lo = prevT;
      let hi = tt;
      while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2000) * 1000;
        if (offsetMinutes(tz, mid) === prevOff) lo = mid;
        else hi = mid;
      }
      out.push({ at: hi, offset: off });
      prevOff = off;
    }
    prevT = tt;
    if (tt >= end) break;
  }
  return out;
}

/** "HH:MM" -> minutes since local midnight. */
export function parseHhMm(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`Invalid time "${s}"`);
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 24 || mi > 59 || (h === 24 && mi !== 0)) throw new Error(`Invalid time "${s}"`);
  return h * 60 + mi;
}

export interface ScheduleWindow {
  /** 0 = Sunday … 6 = Saturday, in the NVR's configured timezone. */
  day: number;
  start: string;
  end: string;
}

/**
 * True when `epochMs` (UTC) falls in a weekly schedule window expressed in
 * local wall time. Windows may cross midnight (e.g. 22:00–06:00). Times
 * skipped by a DST spring-forward simply never occur; repeated times in a
 * fall-back are covered twice — both are the intuitive wall-clock behavior.
 */
export function inSchedule(windows: ScheduleWindow[], tz: string, epochMs: number): boolean {
  const p = localParts(tz, epochMs);
  const minute = p.hour * 60 + p.minute;
  for (const w of windows) {
    const s = parseHhMm(w.start);
    const e = parseHhMm(w.end);
    if (s === e) continue;
    if (s < e) {
      if (w.day === p.weekday && minute >= s && minute < e) return true;
    } else {
      // crosses midnight: [s, 24:00) on w.day and [0, e) on the next day
      if (w.day === p.weekday && minute >= s) return true;
      if ((w.day + 1) % 7 === p.weekday && minute < e) return true;
    }
  }
  return false;
}

export function formatLocal(tz: string, epochMs: number, hour12 = false): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12, timeZoneName: 'short',
  }).format(new Date(epochMs));
}

/** Compact UTC stamp used in filenames: 20260314T020000Z */
export function utcStamp(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function parseUtcStamp(s: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}
