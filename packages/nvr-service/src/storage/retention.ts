import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import type { AlertCenter } from '../domain/alerts.js';
import type { AuditLog } from '../domain/audit.js';
import type { Camera } from '../domain/cameras.js';
import type { Recording, RecordingRepo } from '../domain/recordings.js';
import type { SettingsStore } from '../settings.js';
import { DAY_MS } from '../util/constants.js';
import { diskUsage, GB } from './disk.js';
import type { StorageLayout } from './layout.js';

export interface StorageHealth {
  checkedAt: number;
  available: boolean;
  unavailableReason: string | null;
  totalBytes: number;
  freeBytes: number;
  state: 'ok' | 'warning' | 'critical' | 'unavailable';
  /** True when the low-space policy is "stop-recording" and free space is below the minimum. */
  recordingSuspended: boolean;
  lastCleanupAt: number;
  lastCleanup: { expired: number; expiredBytes: number; lowSpace: number; lowSpaceBytes: number; motionPruned: number };
}

/**
 * Enforces footage lifetime. Footage is deleted ONLY by:
 *   1. per-camera retention (1–14 days),
 *   2. the low-space policy "delete-oldest" when free space is below the
 *      configured minimum (after a warning was raised at the warn level),
 *   3. "record on motion" pruning of segments with no motion nearby,
 *   4. an explicit, confirmed user deletion.
 * Every automatic deletion is counted and written to the audit log.
 */
export class RetentionManager {
  health: StorageHealth = {
    checkedAt: 0, available: false, unavailableReason: null, totalBytes: 0, freeBytes: 0, state: 'ok', recordingSuspended: false,
    lastCleanupAt: 0, lastCleanup: { expired: 0, expiredBytes: 0, lowSpace: 0, lowSpaceBytes: 0, motionPruned: 0 },
  };

  constructor(
    private readonly layout: () => StorageLayout,
    private readonly recordings: RecordingRepo,
    private readonly settings: SettingsStore,
    private readonly alerts: AlertCenter,
    private readonly audit: AuditLog,
    private readonly logger: Logger,
    private readonly cameras: () => Camera[],
  ) {}

  deleteRecording(r: Recording): boolean {
    try {
      fs.rmSync(this.layout().abs(r.relPath), { force: true });
      this.removeEmptyParents(path.dirname(this.layout().abs(r.relPath)));
      this.recordings.delete(r.id);
      return true;
    } catch (e) {
      this.logger.error({ err: e, id: r.id }, 'failed to delete recording');
      return false;
    }
  }

  private removeEmptyParents(dir: string): void {
    const stop = path.resolve(this.layout().root, 'cameras');
    let d = path.resolve(dir);
    for (let i = 0; i < 4 && d.startsWith(stop) && d !== stop; i++) {
      try {
        if (fs.readdirSync(d).length) return;
        fs.rmdirSync(d);
      } catch {
        return;
      }
      d = path.dirname(d);
    }
  }

  /** Apply per-camera retention. */
  cleanupExpired(now = Date.now()): { count: number; bytes: number } {
    let count = 0;
    let bytes = 0;
    const known = new Set<number>();
    for (const cam of this.cameras()) {
      known.add(cam.id);
      const cutoff = now - cam.retentionDays * DAY_MS;
      for (;;) {
        const batch = this.recordings.expired(cam.id, cutoff);
        if (!batch.length) break;
        for (const r of batch) if (this.deleteRecording(r)) { count++; bytes += r.sizeBytes; }
        if (batch.length < 500) break;
      }
    }
    // Recordings of cameras that were deleted while "keep footage" was chosen use the maximum retention.
    for (const s of this.recordings.stats()) {
      if (known.has(s.cameraId)) continue;
      for (const r of this.recordings.expired(s.cameraId, now - 14 * DAY_MS)) if (this.deleteRecording(r)) { count++; bytes += r.sizeBytes; }
    }
    if (count) {
      this.audit.write({ username: 'system' }, 'retention.expired', '', { segments: count, bytes });
      this.logger.info({ count, bytes }, 'expired footage removed by retention policy');
    }
    return { count, bytes };
  }

  /** Motion-only cameras: remove settled segments without motion within the padding window. */
  pruneMotionOnly(now = Date.now()): number {
    let n = 0;
    for (const cam of this.cameras()) {
      if (cam.recordMode !== 'motion') continue;
      const pad = cam.motion.paddingSeconds * 1000;
      const settled = now - 2 * cam.segmentSeconds * 1000 - pad;
      for (const r of this.recordings.range(cam.id, now - 2 * DAY_MS, settled)) {
        if (r.endMs > settled || r.hasMotion) continue;
        if (this.recordings.hasMotionBetween(cam.id, r.startMs - pad, r.endMs + pad)) {
          this.recordings.setMotion(r.id, true);
          continue;
        }
        if (this.deleteRecording(r)) n++;
      }
    }
    if (n) this.audit.write({ username: 'system' }, 'retention.motion_pruned', '', { segments: n });
    return n;
  }

  /** Check disk space and apply the configured low-space policy. */
  async checkSpace(): Promise<StorageHealth> {
    const s = this.settings.get().storage;
    const check = this.layout().check(false);
    const h = this.health;
    h.checkedAt = Date.now();
    if (!check.ok) {
      Object.assign(h, { available: false, unavailableReason: check.reason ?? 'unavailable', state: 'unavailable' as const });
      this.alerts.raise('critical', 'storage_unavailable', `${check.reason} Recording is paused until the storage folder is available.`);
      return h;
    }
    this.alerts.resolve('storage_unavailable');
    const du = await diskUsage(this.layout().root);
    if (!du) return h;
    Object.assign(h, { available: true, unavailableReason: null, totalBytes: du.totalBytes, freeBytes: du.freeBytes });
    const freeGB = du.freeBytes / GB;

    if (freeGB <= s.minFreeGB) {
      h.state = 'critical';
      if (s.lowSpacePolicy === 'delete-oldest') {
        const target = (s.minFreeGB + Math.max(2, s.minFreeGB * 0.1)) * GB;
        let free = du.freeBytes;
        let removed = 0;
        let removedBytes = 0;
        let failures = 0;
        while (free < target) {
          const batch = this.recordings.oldest(50);
          if (!batch.length) break;
          let progressed = false;
          for (const r of batch) {
            if (this.deleteRecording(r)) { removed++; removedBytes += r.sizeBytes; free += r.sizeBytes; progressed = true; } else failures++;
            if (free >= target) break;
          }
          // Never spin on files that cannot be deleted (permissions, locked files).
          if (!progressed) {
            this.alerts.raise('critical', 'low_space_delete_failed', `Free space is low and ${failures} old recording file(s) could not be deleted (check permissions on ${this.layout().root}).`);
            break;
          }
        }
        h.recordingSuspended = false;
        if (removed) {
          h.lastCleanup.lowSpace += removed;
          h.lastCleanup.lowSpaceBytes += removedBytes;
          this.audit.write({ username: 'system' }, 'retention.low_space', '', { segments: removed, bytes: removedBytes, freeGB: Math.round(freeGB * 10) / 10 });
          this.alerts.raise('critical', 'low_space_deleting',
            `Free space fell to ${freeGB.toFixed(1)} GB (minimum ${s.minFreeGB} GB). ${removed} of the oldest recording segments (${(removedBytes / GB).toFixed(1)} GB) were removed early to keep recording. Add storage or reduce retention.`);
        } else if (free < s.minFreeGB * GB) {
          // nothing left to delete — the disk is filled by other data
          h.recordingSuspended = true;
          this.alerts.raise('critical', 'low_space_stopped', `Free space is ${freeGB.toFixed(1)} GB and there is no more footage to remove. Recording is paused to protect the system drive. Free up space on ${this.layout().root}.`);
        }
      } else {
        h.recordingSuspended = true;
        this.alerts.raise('critical', 'low_space_stopped', `Free space is ${freeGB.toFixed(1)} GB (minimum ${s.minFreeGB} GB). Recording is paused per the "stop recording" low-space policy; live view continues. Free up space or change the policy in Storage.`);
      }
    } else {
      h.recordingSuspended = false;
      this.alerts.resolve('low_space_stopped');
      if (freeGB <= s.warnFreeGB) {
        h.state = 'warning';
        const action = s.lowSpacePolicy === 'delete-oldest' ? 'the oldest footage will be removed early' : 'recording will stop';
        this.alerts.raise('warning', 'low_space_warning', `Storage is running low: ${freeGB.toFixed(1)} GB free. At ${s.minFreeGB} GB, ${action}.`);
      } else {
        h.state = 'ok';
        this.alerts.resolve('low_space_warning');
        this.alerts.resolve('low_space_deleting');
      }
    }
    return h;
  }

  async runAll(): Promise<StorageHealth> {
    const exp = this.cleanupExpired();
    const pruned = this.pruneMotionOnly();
    const h = await this.checkSpace();
    h.lastCleanupAt = Date.now();
    h.lastCleanup.expired = exp.count;
    h.lastCleanup.expiredBytes = exp.bytes;
    h.lastCleanup.motionPruned = pruned;
    return h;
  }

  /** Days of footage the free space + existing footage can hold at current bitrates. */
  estimate(): { bytesPerDay: number; projectedDays: number | null; perCamera: { cameraId: number; bytesPerDay: number; neededBytes: number }[] } {
    const cams = this.cameras().filter((c) => c.enabled && c.recordMode !== 'off');
    const perCamera = cams.map((c) => {
      const bpd = this.recordings.bytesPerDay(c.id);
      return { cameraId: c.id, bytesPerDay: bpd, neededBytes: bpd * c.retentionDays };
    });
    const bytesPerDay = perCamera.reduce((a, c) => a + c.bytesPerDay, 0);
    const used = this.recordings.stats().reduce((a, s) => a + (s.bytes ?? 0), 0);
    const budget = this.health.freeBytes + used - this.settings.get().storage.minFreeGB * GB;
    return { bytesPerDay, projectedDays: bytesPerDay > 0 ? Math.max(0, budget / bytesPerDay) : null, perCamera };
  }
}
