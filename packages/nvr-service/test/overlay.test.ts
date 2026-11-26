import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildOverlayFilter, defaultFontCandidates } from '../src/media/overlay.js';

describe('export overlay filter', () => {
  it('is accepted by ffmpeg across a DST transition, with awkward camera names', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-ovl-'));
    // 2026-11-01 05:59:58 UTC = 01:59:58 EDT; two seconds later clocks fall back to 01:00 EST
    const wall = Date.UTC(2026, 10, 1, 5, 59, 58);
    const zone = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'short' });
    const filter = buildOverlayFilter([{ outStart: 0, outEnd: 4, wallStartMs: wall }], {
      cameraName: "Dock: O'Brien [B] 50%, north;\\side", timezone: 'America/New_York', hour12: false, position: 'top-left',
      fontFile: defaultFontCandidates().find((f) => fs.existsSync(f)) ?? null,
      zoneLabel: (t) => zone.formatToParts(new Date(t)).find((p) => p.type === 'timeZoneName')!.value,
    });
    expect((filter.match(/drawtext=/g) ?? []).length).toBe(3); // name + EDT piece + EST piece
    fs.writeFileSync(path.join(dir, 'f.txt'), filter);
    for (const [t, name] of [[1, 'edt.png'], [3, 'est.png']] as const) {
      const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=640x360:r=5:d=4', '-filter_script:v', path.join(dir, 'f.txt'), '-ss', String(t), '-frames:v', '1', '-y', path.join(dir, name)], { encoding: 'utf8' });
      expect(r.stderr).toBe('');
      expect(fs.existsSync(path.join(dir, name))).toBe(true);
    }
  });
});
