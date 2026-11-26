import type { Db } from '../db/index.js';
import { redactSecrets } from '../util/redact.js';

export interface AuditActor { userId?: number | null; username?: string; ip?: string }

export class AuditLog {
  constructor(private readonly db: Db) {}

  write(actor: AuditActor, action: string, target = '', details: Record<string, unknown> = {}): void {
    this.db.run(
      'INSERT INTO audit_log (ts, user_id, username, action, target, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
      Date.now(), actor.userId ?? null, actor.username ?? '', action, target, redactSecrets(JSON.stringify(details)), actor.ip ?? '',
    );
  }

  list(limit = 200, before?: number): unknown[] {
    return this.db.all(
      'SELECT id, ts, user_id AS userId, username, action, target, details, ip FROM audit_log WHERE (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?',
      before ?? null, before ?? null, limit,
    ).map((r) => ({ ...(r as object), details: JSON.parse((r as { details: string }).details) as unknown }));
  }

  prune(olderThanMs: number): void {
    this.db.run('DELETE FROM audit_log WHERE ts < ?', olderThanMs);
  }
}
