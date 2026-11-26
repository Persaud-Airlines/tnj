import fs from 'node:fs';
import path from 'node:path';
import { parseUtcStamp, utcStamp } from '../time/tz.js';

export const STORAGE_MARKER = '.detechtive-fleet-tracker-storage';

/**
 * Predictable on-disk layout (all dates/times in UTC so names never collide
 * across DST changes):
 *
 *   <root>/.detechtive-fleet-tracker-storage        marker file
 *   <root>/cameras/cam-<id>/incoming/<start>.ts      segment being written / awaiting finalization
 *   <root>/cameras/cam-<id>/YYYY/MM/DD/<start>_<end>.mp4   finalized, indexed segments
 *   <root>/cameras/cam-<id>/damaged/                 segments that could not be finalized (kept)
 *   <root>/exports/                                  user exports
 */
export class StorageLayout {
  constructor(public root: string, private readonly liveRoot: string) {}

  cameraDir(id: number): string { return path.join(this.root, 'cameras', `cam-${id}`); }
  incomingDir(id: number): string { return path.join(this.cameraDir(id), 'incoming'); }
  damagedDir(id: number): string { return path.join(this.cameraDir(id), 'damaged'); }
  liveDir(id: number): string { return path.join(this.liveRoot, `cam-${id}`); }
  exportsDir(): string { return path.join(this.root, 'exports'); }

  recordingRelPath(cameraId: number, startMs: number, endMs: number): string {
    const d = new Date(startMs);
    const y = String(d.getUTCFullYear());
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return path.posix.join('cameras', `cam-${cameraId}`, y, m, day, `${utcStamp(startMs)}_${utcStamp(endMs)}.mp4`);
  }

  abs(rel: string): string {
    const p = path.resolve(this.root, ...rel.split('/'));
    const rootResolved = path.resolve(this.root);
    if (p !== rootResolved && !p.startsWith(rootResolved + path.sep)) throw new Error('Path escapes storage root');
    return p;
  }

  /** Parse a finalized file name back into its time range (used to rebuild the index). */
  static parseRecordingName(name: string): { startMs: number; endMs: number } | null {
    const m = /^(\d{8}T\d{6}Z)_(\d{8}T\d{6}Z)\.mp4$/.exec(name);
    if (!m) return null;
    const s = parseUtcStamp(m[1]!);
    const e = parseUtcStamp(m[2]!);
    return s !== null && e !== null && e >= s ? { startMs: s, endMs: e } : null;
  }

  static parseIncomingName(name: string): number | null {
    const m = /^(\d{8}T\d{6}Z)\.ts$/.exec(name);
    return m ? parseUtcStamp(m[1]!) : null;
  }

  /**
   * Storage is usable if the root exists and carries our marker, or is a new
   * empty/initializable folder. If a removable or network drive disappears we
   * must NOT silently start recording onto a different disk.
   */
  check(initialize: boolean): { ok: boolean; reason?: string } {
    try {
      if (!fs.existsSync(this.root)) {
        if (!initialize) return { ok: false, reason: `Storage folder ${this.root} is not available (drive disconnected or folder removed).` };
        fs.mkdirSync(this.root, { recursive: true });
      }
      const marker = path.join(this.root, STORAGE_MARKER);
      if (!fs.existsSync(marker)) {
        if (!initialize) return { ok: false, reason: `Storage folder ${this.root} is missing its Fleet Tracker marker file; it may be a different drive.` };
        fs.writeFileSync(marker, JSON.stringify({ product: 'DE-TECH-TIVE Fleet Tracker', createdAt: new Date().toISOString() }));
      }
      // write test
      const probe = path.join(this.root, `.write-test-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.rmSync(probe);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: `Storage folder ${this.root} is not writable: ${(e as Error).message}` };
    }
  }
}
