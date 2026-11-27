import type { Db } from '../db/index.js';

export interface Recording {
  id: number; cameraId: number; startMs: number; endMs: number; relPath: string; sizeBytes: number;
  codec: string; width: number; height: number; hasMotion: boolean; status: 'ok' | 'damaged';
}

interface Row {
  id: number; camera_id: number; start_ms: number; end_ms: number; rel_path: string; size_bytes: number;
  codec: string; width: number; height: number; has_motion: number; status: 'ok' | 'damaged';
}

const toRec = (r: Row): Recording => ({
  id: r.id, cameraId: r.camera_id, startMs: r.start_ms, endMs: r.end_ms, relPath: r.rel_path, sizeBytes: r.size_bytes,
  codec: r.codec, width: r.width, height: r.height, hasMotion: !!r.has_motion, status: r.status,
});

export interface CameraEvent { id: number; cameraId: number; type: string; startMs: number; endMs: number | null; data: Record<string, unknown> }

export class RecordingRepo {
  constructor(private readonly db: Db) {}

  insert(r: Omit<Recording, 'id'>): number {
    return this.db.run(
      `INSERT INTO recordings (camera_id, start_ms, end_ms, rel_path, size_bytes, codec, width, height, has_motion, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(rel_path) DO NOTHING`,
      r.cameraId, r.startMs, r.endMs, r.relPath, r.sizeBytes, r.codec, r.width, r.height, r.hasMotion ? 1 : 0, r.status, Date.now(),
    ).lastInsertRowid;
  }

  get(id: number): Recording | undefined {
    const r = this.db.get<Row>('SELECT * FROM recordings WHERE id = ?', id);
    return r ? toRec(r) : undefined;
  }

  /** Segments overlapping [from, to). */
  range(cameraId: number, from: number, to: number): Recording[] {
    return this.db.all<Row>('SELECT * FROM recordings WHERE camera_id = ? AND end_ms > ? AND start_ms < ? ORDER BY start_ms', cameraId, from, to).map(toRec);
  }

  /** The segment containing `t`, or the next one after it. */
  at(cameraId: number, t: number): Recording | undefined {
    const r = this.db.get<Row>('SELECT * FROM recordings WHERE camera_id = ? AND end_ms > ? ORDER BY start_ms LIMIT 1', cameraId, t);
    return r ? toRec(r) : undefined;
  }

  expired(cameraId: number, cutoff: number, limit = 500): Recording[] {
    return this.db.all<Row>('SELECT * FROM recordings WHERE camera_id = ? AND end_ms < ? ORDER BY start_ms LIMIT ?', cameraId, cutoff, limit).map(toRec);
  }

  oldest(limit: number): Recording[] {
    return this.db.all<Row>('SELECT * FROM recordings ORDER BY start_ms LIMIT ?', limit).map(toRec);
  }

  /** True if any segment of this camera overlaps [from, to). */
  overlaps(cameraId: number, from: number, to: number): boolean {
    if (to <= from) return false;
    return !!this.db.get('SELECT 1 FROM recordings WHERE camera_id = ? AND start_ms < ? AND end_ms > ? LIMIT 1', cameraId, to, from);
  }

  lastForCamera(cameraId: number): Recording | undefined {
    const r = this.db.get<Row>('SELECT * FROM recordings WHERE camera_id = ? ORDER BY end_ms DESC LIMIT 1', cameraId);
    return r ? toRec(r) : undefined;
  }

  delete(id: number): void {
    this.db.run('DELETE FROM recordings WHERE id = ?', id);
  }

  setMotion(id: number, v: boolean): void {
    this.db.run('UPDATE recordings SET has_motion = ? WHERE id = ?', v ? 1 : 0, id);
  }

  stats(): { cameraId: number; count: number; bytes: number; oldest: number; newest: number }[] {
    return this.db.all(
      'SELECT camera_id AS cameraId, COUNT(*) AS count, SUM(size_bytes) AS bytes, MIN(start_ms) AS oldest, MAX(end_ms) AS newest FROM recordings GROUP BY camera_id',
    );
  }

  /** Average bytes per day over the last `windowMs` of recordings for a camera. */
  bytesPerDay(cameraId: number, windowMs = 86_400_000): number {
    const since = Date.now() - windowMs;
    const r = this.db.get<{ bytes: number | null; dur: number | null }>(
      'SELECT SUM(size_bytes) AS bytes, SUM(end_ms - start_ms) AS dur FROM recordings WHERE camera_id = ? AND end_ms > ?', cameraId, since,
    );
    if (!r?.bytes || !r.dur) return 0;
    return (r.bytes / r.dur) * 86_400_000;
  }

  allPaths(): Set<string> {
    return new Set(this.db.all<{ rel_path: string }>('SELECT rel_path FROM recordings').map((r) => r.rel_path));
  }

  // ---- events -------------------------------------------------------------
  addEvent(cameraId: number, type: string, startMs: number, endMs: number | null, data: Record<string, unknown> = {}): number {
    return this.db.run('INSERT INTO events (camera_id, type, start_ms, end_ms, data) VALUES (?, ?, ?, ?, ?)', cameraId, type, startMs, endMs, JSON.stringify(data)).lastInsertRowid;
  }

  endEvent(id: number, endMs: number, data?: Record<string, unknown>): void {
    if (data) this.db.run('UPDATE events SET end_ms = ?, data = ? WHERE id = ?', endMs, JSON.stringify(data), id);
    else this.db.run('UPDATE events SET end_ms = ? WHERE id = ?', endMs, id);
  }

  events(cameraId: number, from: number, to: number, type?: string): CameraEvent[] {
    return this.db.all<{ id: number; camera_id: number; type: string; start_ms: number; end_ms: number | null; data: string }>(
      'SELECT * FROM events WHERE camera_id = ? AND start_ms < ? AND COALESCE(end_ms, start_ms) >= ? AND (? IS NULL OR type = ?) ORDER BY start_ms LIMIT 5000',
      cameraId, to, from, type ?? null, type ?? null,
    ).map((r) => ({ id: r.id, cameraId: r.camera_id, type: r.type, startMs: r.start_ms, endMs: r.end_ms, data: JSON.parse(r.data) as Record<string, unknown> }));
  }

  hasMotionBetween(cameraId: number, from: number, to: number): boolean {
    return !!this.db.get("SELECT 1 FROM events WHERE camera_id = ? AND type = 'motion' AND start_ms < ? AND COALESCE(end_ms, ?) > ? LIMIT 1", cameraId, to, Date.now(), from);
  }

  pruneEvents(cutoff: number): void {
    this.db.run('DELETE FROM events WHERE COALESCE(end_ms, start_ms) < ?', cutoff);
  }
}
