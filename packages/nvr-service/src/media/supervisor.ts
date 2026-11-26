import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import type { AlertCenter } from '../domain/alerts.js';
import type { Camera, CameraRepo } from '../domain/cameras.js';
import type { RecordingRepo } from '../domain/recordings.js';
import { OnvifClient } from '../onvif/client.js';
import type { SettingsStore } from '../settings.js';
import type { SegmentFinalizer } from '../storage/finalizer.js';
import type { StorageLayout } from '../storage/layout.js';
import type { RetentionManager } from '../storage/retention.js';
import { inSchedule } from '../time/tz.js';
import { withUrlCredentials } from '../util/redact.js';
import type { InputSpec } from './args.js';
import type { FfmpegCapabilities } from './ffmpeg.js';
import { uvcInputArgs } from './uvc.js';
import { CameraWorker, type WorkerPlan, type WorkerStatus } from './worker.js';

export interface SupervisorDeps {
  cameras: CameraRepo;
  recordings: RecordingRepo;
  settings: SettingsStore;
  layout: () => StorageLayout;
  retention: RetentionManager;
  finalizer: () => SegmentFinalizer;
  alerts: AlertCenter;
  caps: () => FfmpegCapabilities;
  logger: Logger;
  /** Tests may inject an input instead of a real device. Never set in production. */
  inputOverride?: (camera: Camera) => InputSpec | null;
}

export function rtspInputArgs(url: string, transport: 'tcp' | 'udp' | 'auto'): string[] {
  const isRtsp = /^rtsps?:/i.test(url);
  const t = isRtsp && transport !== 'auto' ? ['-rtsp_transport', transport] : [];
  const timeout = isRtsp ? ['-timeout', '10000000'] : ['-rw_timeout', '10000000'];
  return [...t, ...timeout, '-fflags', '+genpts+discardcorrupt', '-i', url];
}

/**
 * Owns one CameraWorker per configured camera, decides whether each should
 * be recording right now (mode, schedule, storage health), and reacts to
 * configuration changes. Workers are isolated from one another.
 */
export class Supervisor extends EventEmitter {
  private workers = new Map<number, CameraWorker>();
  private timers: NodeJS.Timeout[] = [];
  private motionEvents = new Map<number, number>();
  private offlineSince = new Map<number, number>();

  constructor(private readonly d: SupervisorDeps) { super(); }

  status(): WorkerStatus[] {
    return [...this.workers.values()].map((w) => ({ ...w.status }));
  }

  statusOf(id: number): WorkerStatus | undefined {
    const w = this.workers.get(id);
    return w ? { ...w.status } : undefined;
  }

  logsOf(id: number): string[] {
    return this.workers.get(id)?.logs ?? [];
  }

  isWriting(id: number): boolean {
    return this.workers.get(id)?.running ?? false;
  }

  worker(id: number): CameraWorker | undefined {
    return this.workers.get(id);
  }

  /** Recording decision for a camera right now; null = record, string = reason not recording. */
  recordingBlockedReason(cam: Camera, now = Date.now()): string | null {
    const h = this.d.retention.health;
    if (cam.recordMode === 'off') return 'Recording is turned off for this camera.';
    if (!h.available && h.checkedAt) return h.unavailableReason ?? 'Storage unavailable.';
    if (h.recordingSuspended) return 'Recording paused: low disk space.';
    if (cam.recordMode === 'schedule' && !inSchedule(cam.schedule, this.d.settings.get().general.timezone, now)) return 'Outside the recording schedule.';
    return null;
  }

  async buildInput(cam: Camera): Promise<InputSpec> {
    const override = this.d.inputOverride?.(cam);
    if (override) return override;
    const s = cam.source;
    const creds = this.d.cameras.credentials(cam.id);
    switch (cam.kind) {
      case 'uvc':
        return { args: uvcInputArgs(s.device!, s), mustEncode: true, stdin: false, fps: s.fps };
      case 'android':
        return {
          args: ['-f', 'h264', '-probesize', '131072', '-analyzeduration', '500000', '-use_wallclock_as_timestamps', '1', '-fflags', '+genpts', '-i', 'pipe:0'],
          mustEncode: false, stdin: true, fps: s.fps ?? 15,
        };
      case 'onvif':
      case 'dvr':
      case 'rtsp': {
        let url = s.url;
        if (s.xaddr && s.profileToken && (cam.kind === 'onvif' || !url)) {
          // ONVIF stream URIs can change (DHCP, firmware); refresh on each connect.
          try {
            const client = new OnvifClient(s.xaddr, creds);
            await client.syncClock();
            url = await client.streamUri(s.profileToken);
            if (url !== s.url) this.d.cameras.setSource(cam.id, { ...s, url });
          } catch (e) {
            if (!url) throw e;
            this.d.logger.warn({ cameraId: cam.id, err: e }, 'ONVIF refresh failed; using last known stream URI');
          }
        }
        if (!url) throw new Error('No stream URL is configured.');
        const authed = creds ? withUrlCredentials(url, creds.username, creds.password) : url;
        return { args: rtspInputArgs(authed, s.transport), mustEncode: /^https?:/i.test(url), stdin: false, fps: s.fps };
      }
    }
  }

  private async plan(cam: Camera): Promise<WorkerPlan> {
    const layout = this.d.layout();
    const input = await this.buildInput(cam);
    const needEncode = input.mustEncode || cam.source.videoMode === 'transcode';
    let encode: WorkerPlan['encode'] = null;
    if (needEncode) {
      const enc = this.d.caps().h264Encoders[0];
      if (!enc) throw new Error('This source must be encoded to H.264 but no working H.264 encoder was found in ffmpeg. See Diagnostics.');
      encode = { encoder: enc, bitrateKbps: cam.source.transcodeBitrateKbps, maxWidth: cam.source.transcodeMaxWidth };
    }
    const blocked = this.recordingBlockedReason(cam);
    const motionOn = cam.motion.enabled || cam.recordMode === 'motion';
    return {
      input, encode,
      record: blocked ? null : { incomingDir: layout.incomingDir(cam.id), segmentSeconds: cam.segmentSeconds },
      recordingBlockedReason: blocked,
      liveDir: layout.liveDir(cam.id),
      motion: motionOn ? { keyframesOnly: cam.motion.keyframesOnly, sensitivity: cam.motion.sensitivity } : null,
    };
  }

  private createWorker(cam: Camera): CameraWorker {
    const w = new CameraWorker(cam, {
      ffmpegPath: this.d.caps().path,
      logger: this.d.logger,
      plan: (c) => this.plan(c),
      onMotionStart: (id, at) => {
        this.motionEvents.set(id, this.d.recordings.addEvent(id, 'motion', at, null));
        this.emit('motion', { cameraId: id, active: true, at });
      },
      onMotionEnd: (id, at, peak) => {
        const ev = this.motionEvents.get(id);
        if (ev) this.d.recordings.endEvent(ev, at, { peak: Math.round(peak * 1000) / 1000 });
        this.motionEvents.delete(id);
        this.emit('motion', { cameraId: id, active: false, at });
      },
      onStateChange: (st) => this.onState(st),
      onSegmentRolled: (id) => setTimeout(() => this.d.finalizer().scan(id), 1500),
    });
    return w;
  }

  private onState(st: WorkerStatus): void {
    const cam = this.workers.get(st.cameraId)?.camera;
    if (st.state === 'offline' || st.state === 'error') {
      if (!this.offlineSince.has(st.cameraId)) this.offlineSince.set(st.cameraId, Date.now());
    } else if (st.state === 'online') {
      this.offlineSince.delete(st.cameraId);
      this.d.alerts.resolve('camera_offline', st.cameraId);
    } else {
      this.offlineSince.delete(st.cameraId);
      if (st.state === 'disabled' || st.state === 'idle') this.d.alerts.resolve('camera_offline', st.cameraId);
    }
    if (cam) this.emit('status', st);
  }

  private checkOfflineAlerts(): void {
    const now = Date.now();
    for (const [id, since] of this.offlineSince) {
      if (now - since < 120_000) continue;
      const w = this.workers.get(id);
      if (!w) continue;
      const err = w.status.error?.message ?? 'No video.';
      this.d.alerts.raise('warning', 'camera_offline', `Camera "${w.camera.name}" has been offline for ${Math.round((now - since) / 60000)} min. ${err}`, id);
    }
  }

  async startAll(): Promise<void> {
    for (const cam of this.d.cameras.list()) {
      const w = this.createWorker(cam);
      this.workers.set(cam.id, w);
      w.start();
    }
    this.timers.push(setInterval(() => this.reevaluate(), 30_000));
    this.timers.push(setInterval(() => this.d.finalizer().scanAll([...this.workers.keys()]), 15_000));
    this.timers.push(setInterval(() => this.checkOfflineAlerts(), 30_000));
  }

  /** Restart workers whose desired recording state changed (schedule, storage). */
  reevaluate(): void {
    for (const w of this.workers.values()) {
      if (!w.camera.enabled || !w.running) continue;
      const wantRecord = this.recordingBlockedReason(w.camera) === null;
      const isRecordingPlan = w.status.recordingBlockedReason === null;
      if (wantRecord !== isRecordingPlan) void w.restart(wantRecord ? 'recording window opened' : 'recording window closed');
    }
  }

  /** Apply a camera create/update. */
  async reload(cameraId: number): Promise<void> {
    const cam = this.d.cameras.get(cameraId);
    const old = this.workers.get(cameraId);
    if (old) {
      await old.stop();
      this.workers.delete(cameraId);
    }
    if (!cam) return;
    const w = this.createWorker(cam);
    this.workers.set(cam.id, w);
    w.start();
    this.emit('status', { ...w.status });
  }

  async remove(cameraId: number): Promise<void> {
    const w = this.workers.get(cameraId);
    if (w) await w.stop();
    this.workers.delete(cameraId);
    this.offlineSince.delete(cameraId);
    this.d.alerts.resolve('camera_offline', cameraId);
    this.d.finalizer().scan(cameraId);
  }

  async stopAll(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await Promise.all([...this.workers.values()].map((w) => w.stop()));
  }
}
