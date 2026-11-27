import { describe, expect, it } from 'vitest';
import { addLocalDays, startOfLocalDay, zonedToUtc, formatDateTime } from './time';

describe('zonedToUtc', () => {
  it('converts normal times', () => {
    expect(zonedToUtc(2026, 7, 4, 12, 0, 0, 'America/New_York')).toBe(Date.UTC(2026, 6, 4, 16));
    expect(zonedToUtc(2026, 1, 4, 12, 0, 0, 'Europe/Berlin')).toBe(Date.UTC(2026, 0, 4, 11));
  });
  it('picks the earlier instant for repeated fall-back times', () => {
    // 2026-11-01 01:30 occurs twice in New York; first is EDT (05:30 UTC)
    expect(zonedToUtc(2026, 11, 1, 1, 30, 0, 'America/New_York')).toBe(Date.UTC(2026, 10, 1, 5, 30));
  });
  it('shifts skipped spring-forward times', () => {
    // 2026-03-08 02:30 does not exist in New York
    const t = zonedToUtc(2026, 3, 8, 2, 30, 0, 'America/New_York');
    expect(formatDateTime(t, { timezone: 'America/New_York', hour12: false })).toContain('03:30');
  });
  it('handles 23- and 25-hour days', () => {
    const tz = 'America/New_York';
    const d1 = startOfLocalDay(Date.UTC(2026, 2, 8, 12), tz);
    expect(addLocalDays(d1, 1, tz) - d1).toBe(23 * 3600_000);
    const d2 = startOfLocalDay(Date.UTC(2026, 10, 1, 12), tz);
    expect(addLocalDays(d2, 1, tz) - d2).toBe(25 * 3600_000);
  });
});
