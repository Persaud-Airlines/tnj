import { EventEmitter } from 'node:events';
import type { Db } from '../db/index.js';
import { redactSecrets } from '../util/redact.js';

export type AlertLevel = 'info' | 'warning' | 'critical';
export interface Alert {
  id: number; level: AlertLevel; code: string; cameraId: number | null; message: string;
  createdAt: number; updatedAt: number; resolvedAt: number | null; acknowledgedAt: number | null; occurrences: number;
}

/**
 * Alerts are de-duplicated by (code, cameraId): raising an open alert again
 * updates it instead of creating noise. Resolving closes it.
 */
export class AlertCenter extends EventEmitter {
  constructor(private readonly db: Db) { super(); }

  raise(level: AlertLevel, code: string, message: string, cameraId: number | null = null): void {
    const msg = redactSecrets(message);
    const now = Date.now();
    const open = this.db.get<{ id: number; level: AlertLevel; message: string }>(
      'SELECT id, level, message FROM alerts WHERE resolved_at IS NULL AND code = ? AND camera_id IS ?', code, cameraId,
    );
    if (open) {
      this.db.run('UPDATE alerts SET level = ?, message = ?, updated_at = ?, occurrences = occurrences + 1 WHERE id = ?', level, msg, now, open.id);
      if (open.level !== level || open.message !== msg) this.emit('changed');
      return;
    }
    this.db.run('INSERT INTO alerts (level, code, camera_id, message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', level, code, cameraId, msg, now, now);
    this.emit('changed');
  }

  resolve(code: string, cameraId: number | null = null): void {
    const r = this.db.run('UPDATE alerts SET resolved_at = ? WHERE resolved_at IS NULL AND code = ? AND camera_id IS ?', Date.now(), code, cameraId);
    if (r.changes) this.emit('changed');
  }

  acknowledge(id: number): void {
    this.db.run('UPDATE alerts SET acknowledged_at = ? WHERE id = ?', Date.now(), id);
    this.emit('changed');
  }

  open(): Alert[] {
    return this.db.all<Alert>(
      `SELECT id, level, code, camera_id AS cameraId, message, created_at AS createdAt, updated_at AS updatedAt, resolved_at AS resolvedAt,
              acknowledged_at AS acknowledgedAt, occurrences FROM alerts WHERE resolved_at IS NULL
       ORDER BY CASE level WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, updated_at DESC`,
    );
  }

  recent(limit = 200): Alert[] {
    return this.db.all<Alert>(
      `SELECT id, level, code, camera_id AS cameraId, message, created_at AS createdAt, updated_at AS updatedAt, resolved_at AS resolvedAt,
              acknowledged_at AS acknowledgedAt, occurrences FROM alerts ORDER BY updated_at DESC LIMIT ?`, limit,
    );
  }
}
