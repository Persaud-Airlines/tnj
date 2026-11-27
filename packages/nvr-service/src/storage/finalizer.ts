import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import type { AlertCenter } from '../domain/alerts.js';
import type { RecordingRepo } from '../domain/recordings.js';
import { probeFile, run } from '../media/ffmpeg.js';
import { StorageLayout } from './layout.js';

/**
 * Turns crash-safe MPEG-TS segments in `incoming/` into indexed, seekable
 * MP4 files (stream copy, no re-encode). Runs continuously and at startup,
 * so segments interrupted by a crash or power loss are recovered: a
 * truncated TS file is still remuxable up to its last complete packet.
 * Segments that cannot be recovered are moved to `damaged/` — never deleted
 * (except empty/near-empty stubs from failed connection attempts).
 */
export class SegmentFinalizer {
  private queue = new Set<string>();
  private inFlight = new Set<string>();
  private active = 0;
  private readonly concurrency = 2;
  stats = { finalized: 0, damaged: 0, discardedEmpty: 0, lastFinalizedAt: 0, lastError: '' };

  constructor(
    private readonly layout: () => StorageLayout,
    private readonly recordings: RecordingRepo,
    private readonly alerts: AlertCenter,
    private readonly logger: Logger,
    private readonly ffmpegPath: string,
    private readonly ffprobePath: string,
    /** Returns true if the camera's ffmpeg currently writes into incoming/. */
    private readonly isWriting: (cameraId: number) => boolean,
    private readonly onFinalized: (cameraId: number, recId: number, startMs: number, endMs: number) => void,
  ) {}

  /** Scan a camera's incoming folder and enqueue completed segments. */
  scan(cameraId: number): void {
    const dir = this.layout().incomingDir(cameraId);
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.ts')).sort();
    } catch {
      return;
    }
    // While ffmpeg runs, the newest file is still being written.
    const writing = this.isWriting(cameraId);
    const ready = writing ? names.slice(0, -1) : names;
    for (const n of ready) {
      const full = path.join(dir, n);
      if (!this.inFlight.has(full)) this.queue.add(`${cameraId}|${full}`);
    }
    this.pump();
  }

  scanAll(cameraIds: number[]): void {
    for (const id of cameraIds) this.scan(id);
  }

  get pending(): number { return this.queue.size + this.active; }

  private pump(): void {
    while (this.active < this.concurrency && this.queue.size) {
      const item = this.queue.values().next().value as string;
      this.queue.delete(item);
      const sep = item.indexOf('|');
      const cameraId = Number(item.slice(0, sep));
      const file = item.slice(sep + 1);
      if (this.inFlight.has(file)) continue;
      this.inFlight.add(file);
      this.active++;
      this.finalize(cameraId, file)
        .catch((e: Error) => {
          this.stats.lastError = e.message;
          this.logger.error({ err: e, cameraId }, 'segment finalization failed');
        })
        .finally(() => {
          this.active--;
          this.inFlight.delete(file);
          this.pump();
        });
    }
  }

  /** Wait until the queue drains (used at shutdown and in tests). */
  async drain(timeoutMs = 60000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.pending > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  }

  private async finalize(cameraId: number, file: string): Promise<void> {
    const layout = this.layout();
    if (!fs.existsSync(file)) return;
    const st = fs.statSync(file);
    const nameStart = StorageLayout.parseIncomingName(path.basename(file));
    if (st.size < 4096) {
      fs.rmSync(file, { force: true });
      this.stats.discardedEmpty++;
      return;
    }
    const info = await probeFile(this.ffprobePath, file);
    if (!info || info.durationSec < 0.5 || nameStart === null) {
      this.quarantine(cameraId, file, info ? 'too short / unnamed' : 'unreadable');
      return;
    }
    // Segment names come from ffmpeg's strftime with TZ forced to UTC. If a platform's C runtime
    // ignored TZ, names would be in local time; cross-check with the file creation time.
    let startMs = nameStart;
    const birth = st.birthtimeMs;
    if (birth > 0 && Math.abs(birth - nameStart) > 5 * 60_000 && Math.abs(birth - nameStart) < 15 * 3600_000) {
      startMs = Math.round(birth / 1000) * 1000;
      this.logger.warn({ cameraId, name: path.basename(file), birth: new Date(birth).toISOString() }, 'segment name does not match file creation time; using creation time');
    }
    const endMs = startMs + Math.round(info.durationSec * 1000);
    const rel = layout.recordingRelPath(cameraId, startMs, endMs);
    const out = layout.abs(rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const tmp = `${out}.part`;
    const tag = info.codec === 'hevc' ? ['-tag:v', 'hvc1'] : [];
    const r = await run(this.ffmpegPath, ['-hide_banner', '-nostdin', '-v', 'error', '-fflags', '+genpts+discardcorrupt', '-i', file, '-map', '0:v:0', '-c', 'copy', ...tag, '-movflags', '+faststart', '-f', 'mp4', '-y', tmp], { timeoutMs: 10 * 60_000 });
    if (r.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 1024) {
      fs.rmSync(tmp, { force: true });
      this.quarantine(cameraId, file, `remux failed: ${r.stderr.trim().slice(0, 200)}`);
      return;
    }
    fs.renameSync(tmp, out);
    const size = fs.statSync(out).size;

    // Order-independent overlap check (segments may finalize out of order).
    if (this.recordings.overlaps(cameraId, startMs + 10_000, endMs - 10_000)) {
      this.alerts.raise('warning', 'recording_overlap', `New footage for camera ${cameraId} overlaps existing footage, which usually means the system clock was moved back. Both copies are kept.`, cameraId);
    }
    const id = this.recordings.insert({
      cameraId, startMs, endMs, relPath: rel, sizeBytes: size, codec: info.codec, width: info.width, height: info.height,
      hasMotion: this.recordings.hasMotionBetween(cameraId, startMs, endMs), status: 'ok',
    });
    fs.rmSync(file, { force: true });
    this.stats.finalized++;
    this.stats.lastFinalizedAt = Date.now();
    this.alerts.resolve('finalize_failed', cameraId);
    this.onFinalized(cameraId, id, startMs, endMs);
  }

  private quarantine(cameraId: number, file: string, reason: string): void {
    const dir = this.layout().damagedDir(cameraId);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, path.basename(file));
    try {
      fs.renameSync(file, dest);
    } catch {
      fs.copyFileSync(file, dest);
      fs.rmSync(file, { force: true });
    }
    this.stats.damaged++;
    this.logger.warn({ cameraId, file: path.basename(file), reason }, 'segment moved to damaged/');
    this.alerts.raise('warning', 'finalize_failed', `A recording segment for camera ${cameraId} could not be processed and was kept in the "damaged" folder (${reason.slice(0, 120)}).`, cameraId);
  }
}
