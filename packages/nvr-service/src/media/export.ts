import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import type { Db } from '../db/index.js';
import type { CameraRepo } from '../domain/cameras.js';
import type { RecordingRepo } from '../domain/recordings.js';
import type { SettingsStore } from '../settings.js';
import type { StorageLayout } from '../storage/layout.js';
import { localParts } from '../time/tz.js';
import type { FfmpegCapabilities } from './ffmpeg.js';
import { filterScriptArgs, h264EncoderArgs, ffPath } from './ffmpeg.js';
import { buildOverlayFilter, defaultFontCandidates, type OverlayPiece } from './overlay.js';

export const MAX_EXPORT_MS = 24 * 3600_000;

export interface ExportJob {
  id: number; cameraId: number; startMs: number; endMs: number; overlay: boolean;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; progress: number; relPath: string | null; sizeBytes: number | null;
  error: string | null; createdBy: number | null; createdAt: number; finishedAt: number | null;
}

interface Row {
  id: number; camera_id: number; start_ms: number; end_ms: number; overlay: number; status: ExportJob['status']; progress: number;
  rel_path: string | null; size_bytes: number | null; error: string | null; created_by: number | null; created_at: number; finished_at: number | null;
}
const toJob = (r: Row): ExportJob => ({
  id: r.id, cameraId: r.camera_id, startMs: r.start_ms, endMs: r.end_ms, overlay: !!r.overlay, status: r.status, progress: r.progress,
  relPath: r.rel_path, sizeBytes: r.size_bytes, error: r.error, createdBy: r.created_by, createdAt: r.created_at, finishedAt: r.finished_at,
});

export class ExportError extends Error {}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'camera';
}

/**
 * Exports a time range of one camera to a single MP4. Original recordings
 * are only read, never modified. Without overlay, streams are copied (fast,
 * starts at the nearest preceding keyframe); with overlay, video is
 * re-encoded with burned-in camera name and local timestamps.
 */
export class ExportManager {
  private running: { id: number; child: ChildProcess } | null = null;

  constructor(
    private readonly db: Db,
    private readonly cameras: CameraRepo,
    private readonly recordings: RecordingRepo,
    private readonly settings: SettingsStore,
    private readonly layout: () => StorageLayout,
    private readonly caps: () => FfmpegCapabilities,
    private readonly logger: Logger,
  ) {
    // Jobs interrupted by a restart cannot be resumed.
    db.run("UPDATE exports SET status = 'failed', error = 'Interrupted by service restart', finished_at = ? WHERE status IN ('queued','running')", Date.now());
  }

  list(userId: number | null): ExportJob[] {
    return this.db.all<Row>('SELECT * FROM exports WHERE (? IS NULL OR created_by = ?) ORDER BY id DESC LIMIT 100', userId, userId).map(toJob);
  }

  get(id: number): ExportJob | undefined {
    const r = this.db.get<Row>('SELECT * FROM exports WHERE id = ?', id);
    return r ? toJob(r) : undefined;
  }

  create(cameraId: number, startMs: number, endMs: number, overlay: boolean, userId: number | null): ExportJob {
    if (!(endMs > startMs)) throw new ExportError('The end time must be after the start time.');
    if (endMs - startMs > MAX_EXPORT_MS) throw new ExportError('Exports are limited to 24 hours; split longer ranges.');
    if (!this.cameras.get(cameraId)) throw new ExportError('Camera not found.');
    const segs = this.recordings.range(cameraId, startMs, endMs).filter((s) => s.status === 'ok');
    if (!segs.length) throw new ExportError('No recorded footage exists in the selected time range.');
    if (overlay && !this.caps().h264Encoders.length) throw new ExportError('No working H.264 encoder is available for overlay export. Export without overlay or see Diagnostics.');
    const id = this.db.run(
      "INSERT INTO exports (camera_id, start_ms, end_ms, overlay, status, created_by, created_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)",
      cameraId, startMs, endMs, overlay ? 1 : 0, userId, Date.now(),
    ).lastInsertRowid;
    setImmediate(() => this.pump());
    return this.get(id)!;
  }

  cancel(id: number): void {
    const j = this.get(id);
    if (!j) return;
    if (j.status === 'queued') this.db.run("UPDATE exports SET status = 'cancelled', finished_at = ? WHERE id = ?", Date.now(), id);
    if (this.running?.id === id) this.running.child.kill('SIGKILL');
  }

  delete(id: number): void {
    const j = this.get(id);
    if (!j) return;
    this.cancel(id);
    if (j.relPath) fs.rmSync(this.layout().abs(j.relPath), { force: true });
    this.db.run('DELETE FROM exports WHERE id = ?', id);
  }

  private pump(): void {
    if (this.running) return;
    const next = this.db.get<Row>("SELECT * FROM exports WHERE status = 'queued' ORDER BY id LIMIT 1");
    if (!next) return;
    void this.runJob(toJob(next)).finally(() => {
      this.running = null;
      this.pump();
    });
  }

  private fail(id: number, error: string): void {
    this.db.run("UPDATE exports SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status != 'cancelled'", error.slice(0, 500), Date.now(), id);
  }

  private async runJob(job: ExportJob): Promise<void> {
    const cam = this.cameras.get(job.cameraId);
    const layout = this.layout();
    const segs = this.recordings.range(job.cameraId, job.startMs, job.endMs).filter((s) => s.status === 'ok' && fs.existsSync(layout.abs(s.relPath)));
    if (!cam || !segs.length) return this.fail(job.id, 'Footage is no longer available (deleted by retention?).');
    const general = this.settings.get().general;

    // Concat list + timeline pieces for the overlay. Stream-copy exports use
    // in/out points (cut at keyframes). Overlay exports concatenate whole
    // segments, draw the overlay on the original timeline, then trim
    // frame-accurately with the trim filter.
    const lines: string[] = ['ffconcat version 1.0'];
    const pieces: OverlayPiece[] = [];
    let out = 0;
    let trimStart = 0;
    let trimEnd = 0;
    for (const s of segs) {
      const from = Math.max(s.startMs, job.startMs);
      const to = Math.min(s.endMs, job.endMs);
      if (to - from < 200) continue;
      lines.push(`file '${ffPath(layout.abs(s.relPath)).replace(/'/g, "'\\''")}'`);
      if (job.overlay) {
        if (!pieces.length) trimStart = out + (from - s.startMs) / 1000;
        pieces.push({ outStart: out, outEnd: out + (s.endMs - s.startMs) / 1000, wallStartMs: s.startMs });
        trimEnd = out + (to - s.startMs) / 1000;
        out += (s.endMs - s.startMs) / 1000;
      } else {
        if (from > s.startMs) lines.push(`inpoint ${((from - s.startMs) / 1000).toFixed(3)}`);
        if (to < s.endMs) lines.push(`outpoint ${((to - s.startMs) / 1000).toFixed(3)}`);
        const dur = (to - from) / 1000;
        pieces.push({ outStart: out, outEnd: out + dur, wallStartMs: from });
        out += dur;
      }
    }
    if (!pieces.length) return this.fail(job.id, 'No footage in the selected range.');
    const totalSec = job.overlay ? trimEnd - trimStart : out;
    const dir = layout.exportsDir();
    fs.mkdirSync(dir, { recursive: true });
    const lp = localParts(general.timezone, job.startMs);
    const stamp = `${lp.year}${String(lp.month).padStart(2, '0')}${String(lp.day).padStart(2, '0')}-${String(lp.hour).padStart(2, '0')}${String(lp.minute).padStart(2, '0')}${String(lp.second).padStart(2, '0')}`;
    const fileName = `${safeName(cam.name)}_${stamp}_${Math.round(totalSec)}s_${job.id}.mp4`;
    const outFile = path.join(dir, fileName);
    const listFile = path.join(dir, `.export-${job.id}.ffconcat`);
    const filterFile = path.join(dir, `.export-${job.id}.filter`);
    fs.writeFileSync(listFile, lines.join('\n') + '\n');

    const args = ['-hide_banner', '-nostdin', '-v', 'error', '-progress', 'pipe:1', '-f', 'concat', '-safe', '0', '-i', listFile, '-map', '0:v:0'];
    if (job.overlay) {
      const fontFile = defaultFontCandidates().find((f) => fs.existsSync(f)) ?? null;
      const zoneFmt = new Intl.DateTimeFormat('en-US', { timeZone: general.timezone, timeZoneName: 'short' });
      const filter = buildOverlayFilter(pieces, {
        cameraName: cam.name, timezone: general.timezone, hour12: general.hour12, position: general.timestampPosition, fontFile,
        zoneLabel: (t) => zoneFmt.formatToParts(new Date(t)).find((p) => p.type === 'timeZoneName')?.value ?? '',
      });
      fs.writeFileSync(filterFile, `${filter},trim=start=${trimStart.toFixed(3)}:end=${trimEnd.toFixed(3)},setpts=PTS-STARTPTS`);
      const enc = this.caps().h264Encoders[0]!;
      args.push(...filterScriptArgs(this.caps(), filterFile), ...h264EncoderArgs(enc, 4000, 50).filter((a) => a !== 'zerolatency' && a !== '-tune'));
    } else {
      args.push('-c', 'copy');
    }
    args.push('-movflags', '+faststart', '-f', 'mp4', '-y', `${outFile}.part`);

    this.db.run("UPDATE exports SET status = 'running', progress = 0 WHERE id = ?", job.id);
    const child = spawn(this.caps().path, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.running = { id: job.id, child };
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => { if (stderr.length < 20000) stderr += d.toString(); });
    let lastWrite = 0;
    child.stdout.on('data', (d: Buffer) => {
      const m = /out_time_us=(\d+)/g;
      let x: RegExpExecArray | null;
      let us = -1;
      while ((x = m.exec(d.toString()))) us = Number(x[1]);
      if (us >= 0 && totalSec > 0 && Date.now() - lastWrite > 500) {
        lastWrite = Date.now();
        this.db.run('UPDATE exports SET progress = ? WHERE id = ?', Math.min(0.99, us / 1e6 / totalSec), job.id);
      }
    });
    const code: number | null = await new Promise((resolve) => {
      child.on('error', (e) => { stderr += String(e); resolve(-1); });
      child.on('close', resolve);
    });
    fs.rmSync(listFile, { force: true });
    fs.rmSync(filterFile, { force: true });
    if (this.get(job.id)?.status === 'cancelled' || (code !== 0 && child.killed)) {
      fs.rmSync(`${outFile}.part`, { force: true });
      this.db.run("UPDATE exports SET status = 'cancelled', finished_at = ? WHERE id = ?", Date.now(), job.id);
      return;
    }
    if (code !== 0 || !fs.existsSync(`${outFile}.part`)) {
      fs.rmSync(`${outFile}.part`, { force: true });
      this.logger.error({ jobId: job.id, stderr: stderr.slice(-1000) }, 'export failed');
      return this.fail(job.id, `ffmpeg failed: ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300) || `exit ${code}`}`);
    }
    fs.renameSync(`${outFile}.part`, outFile);
    const rel = path.posix.join('exports', fileName);
    this.db.run("UPDATE exports SET status = 'done', progress = 1, rel_path = ?, size_bytes = ?, finished_at = ? WHERE id = ?", rel, fs.statSync(outFile).size, Date.now(), job.id);
  }
}
