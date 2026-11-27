import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import type { Logger } from 'pino';
import type { Camera } from '../domain/cameras.js';
import { redactSecrets } from '../util/redact.js';
import { buildFfmpegArgs, type InputSpec } from './args.js';
import { classifyFfmpegError } from './ffmpeg.js';
import { MotionDetector } from './motion.js';

export type WorkerState = 'disabled' | 'idle' | 'waiting' | 'connecting' | 'online' | 'offline' | 'error';

export interface WorkerStatus {
  cameraId: number;
  state: WorkerState;
  recording: boolean;
  /** Why recording is not active even though the camera is (schedule, storage, mode). */
  recordingBlockedReason: string | null;
  lastFrameAt: number | null;
  onlineSince: number | null;
  error: { code: string; message: string; hint: string } | null;
  codec: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  bitrateKbps: number | null;
  restarts: number;
  nextRetryAt: number | null;
  motionActive: boolean;
  liveAvailable: boolean;
  /** Android only: whether the phone is connected. */
  deviceConnected?: boolean;
}

export interface WorkerPlan {
  input: InputSpec;
  encode: { encoder: string; bitrateKbps: number; maxWidth: number } | null;
  record: { incomingDir: string; segmentSeconds: number } | null;
  recordingBlockedReason: string | null;
  liveDir: string;
  motion: { keyframesOnly: boolean; sensitivity: number } | null;
}

export interface WorkerDeps {
  ffmpegPath: string;
  logger: Logger;
  /** Build a launch plan (resolves ONVIF URIs, decrypts credentials, checks schedule/storage). */
  plan(camera: Camera): Promise<WorkerPlan>;
  onMotionStart(cameraId: number, at: number): void;
  onMotionEnd(cameraId: number, at: number, peak: number): void;
  onStateChange(status: WorkerStatus): void;
  onSegmentRolled(cameraId: number): void;
}

const LOG_RING = 200;

/**
 * One ffmpeg process per camera. Each worker is fully independent: a camera
 * that hangs, crashes, or floods errors only affects its own process; the
 * supervisor and other cameras keep running. A stall watchdog restarts the
 * process when no frames arrive within the configured timeout, with
 * exponential backoff between attempts.
 */
export class CameraWorker extends EventEmitter {
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private desired = false;
  private backoffMs: number;
  private retryTimer: NodeJS.Timeout | null = null;
  private stallTimer: NodeJS.Timeout | null = null;
  private lastFrameCount = -1;
  private lastOutTimeUs = Number.NEGATIVE_INFINITY;
  private readonly logRing: string[] = [];
  private motion: MotionDetector | null = null;
  private stderrBuf = '';
  private currentPlan: WorkerPlan | null = null;
  private stopping: Promise<void> | null = null;
  readonly status: WorkerStatus;

  constructor(public camera: Camera, private readonly deps: WorkerDeps) {
    super();
    this.backoffMs = camera.reconnect.initialDelaySec * 1000;
    this.status = {
      cameraId: camera.id, state: camera.enabled ? 'idle' : 'disabled', recording: false, recordingBlockedReason: null,
      lastFrameAt: null, onlineSince: null, error: null, codec: null, width: null, height: null, fps: null, bitrateKbps: null,
      restarts: 0, nextRetryAt: null, motionActive: false, liveAvailable: false,
      ...(camera.kind === 'android' ? { deviceConnected: false } : {}),
    };
  }

  get logs(): string[] { return [...this.logRing]; }
  get running(): boolean { return !!this.child; }
  get isStdinInput(): boolean { return this.camera.kind === 'android'; }

  private setState(patch: Partial<WorkerStatus>): void {
    Object.assign(this.status, patch);
    this.deps.onStateChange({ ...this.status });
  }

  private log(line: string): void {
    const clean = redactSecrets(line).slice(0, 500);
    this.logRing.push(`${new Date().toISOString()} ${clean}`);
    if (this.logRing.length > LOG_RING) this.logRing.shift();
  }

  /** Start (or keep) the stream running. For Android, this waits for the phone. */
  start(): void {
    if (!this.camera.enabled) {
      this.setState({ state: 'disabled' });
      return;
    }
    this.desired = true;
    if (this.isStdinInput) {
      if (!this.child) this.setState({ state: 'waiting', error: null });
      return;
    }
    if (!this.child && !this.retryTimer) void this.launch();
  }

  async stop(finalState: WorkerState = 'idle'): Promise<void> {
    this.desired = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    await this.killChild();
    this.setState({ state: this.camera.enabled ? finalState : 'disabled', recording: false, liveAvailable: false, nextRetryAt: null, motionActive: false });
  }

  async restart(reason: string): Promise<void> {
    this.log(`restart requested: ${reason}`);
    const wasDesired = this.desired || this.camera.enabled;
    await this.killChild();
    if (wasDesired) {
      this.backoffMs = this.camera.reconnect.initialDelaySec * 1000;
      this.start();
    }
  }

  /** Android ingest: begin a session; returns a writable sink for Annex-B H.264. */
  async attachIngest(meta: { fps?: number }): Promise<Writable> {
    if (!this.isStdinInput) throw new Error('Not an Android camera');
    await this.killChild();
    this.desired = true;
    await this.launch(meta);
    if (!this.child) throw new Error(this.status.error?.message ?? 'Could not start recording pipeline');
    this.setState({ deviceConnected: true });
    return this.child.stdin;
  }

  async detachIngest(): Promise<void> {
    if (!this.isStdinInput) return;
    const c = this.child;
    if (c) {
      c.stdin.end();
      await this.waitExit(c, 8000);
    }
    this.setState({ deviceConnected: false, state: this.desired && this.camera.enabled ? 'waiting' : this.status.state });
  }

  private waitExit(c: ChildProcessByStdio<Writable, Readable, Readable>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (c.exitCode !== null || c.signalCode !== null) return resolve();
      const t = setTimeout(() => { c.kill('SIGKILL'); }, ms);
      c.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }

  private async killChild(): Promise<void> {
    if (this.stopping) return this.stopping;
    const c = this.child;
    if (!c) return;
    this.stopping = (async () => {
      try {
        // Ask ffmpeg to finish cleanly ('q' on stdin), then force after a grace period.
        if (this.isStdinInput) c.stdin.end();
        else if (c.stdin.writable) c.stdin.write('q');
      } catch { /* ignore */ }
      await this.waitExit(c, 5000);
    })();
    try { await this.stopping; } finally { this.stopping = null; }
  }

  private scheduleRetry(): void {
    if (!this.desired || this.isStdinInput) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.camera.reconnect.maxDelaySec * 1000);
    this.setState({ nextRetryAt: Date.now() + delay });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.desired) void this.launch();
    }, delay);
  }

  private armStallTimer(): void {
    if (this.stallTimer) clearTimeout(this.stallTimer);
    const ms = this.camera.reconnect.stallTimeoutSec * 1000;
    this.stallTimer = setTimeout(() => {
      if (!this.child) return;
      const msg = this.status.state === 'online' ? 'Stream stalled: no frames received' : 'Timed out waiting for the first frame';
      this.log(msg);
      this.setState({ error: { code: 'stall', message: msg, hint: 'The stream stopped delivering video. Fleet Tracker will reconnect automatically; check network stability or camera load if this repeats.' } });
      this.child.kill('SIGKILL');
    }, ms);
  }

  private async launch(meta: { fps?: number } = {}): Promise<void> {
    this.setState({ state: 'connecting', nextRetryAt: null });
    let plan: WorkerPlan;
    try {
      plan = await this.deps.plan(this.camera);
    } catch (e) {
      const message = redactSecrets((e as Error).message);
      this.log(`plan failed: ${message}`);
      this.setState({ state: 'error', error: { code: 'config', message, hint: 'Open camera settings and use "Test connection" to diagnose.' } });
      this.scheduleRetry();
      return;
    }
    if (!this.desired) return;
    if (meta.fps) plan.input.fps = meta.fps;
    this.currentPlan = plan;
    try {
      fs.rmSync(plan.liveDir, { recursive: true, force: true });
      fs.mkdirSync(plan.liveDir, { recursive: true });
      if (plan.record) fs.mkdirSync(plan.record.incomingDir, { recursive: true });
    } catch (e) {
      this.setState({ state: 'error', error: { code: 'storage', message: (e as Error).message, hint: 'Check the storage folder in Storage settings.' } });
      this.scheduleRetry();
      return;
    }

    const args = buildFfmpegArgs({
      input: plan.input, encode: plan.encode, record: plan.record, live: { dir: plan.liveDir },
      motion: plan.motion ? { keyframesOnly: plan.motion.keyframesOnly } : null,
    });
    this.log(`spawn ffmpeg ${redactSecrets(args.join(' '))}`);
    const child = spawn(this.deps.ffmpegPath, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      // strftime segment names must be UTC regardless of the machine's zone.
      env: { ...process.env, TZ: 'UTC0' },
    });
    this.child = child;
    this.lastFrameCount = -1;
    this.lastOutTimeUs = Number.NEGATIVE_INFINITY;
    this.progress = {};
    this.stderrBuf = '';
    this.status.restarts += 1;
    this.setState({
      recording: false, recordingBlockedReason: plan.recordingBlockedReason, error: null,
      codec: null, fps: null, bitrateKbps: null,
    });
    this.armStallTimer();

    if (plan.motion) {
      const md = new MotionDetector(plan.motion.sensitivity, plan.motion.keyframesOnly ? 1 : 2);
      md.on('start', (t: number) => { this.setState({ motionActive: true }); this.deps.onMotionStart(this.camera.id, t); });
      md.on('end', (t: number, peak: number) => { this.setState({ motionActive: false }); this.deps.onMotionEnd(this.camera.id, t, peak); });
      this.motion = md;
      child.stdout.on('data', (d: Buffer) => md.push(d));
    } else {
      child.stdout.resume();
    }
    child.stdin.on('error', () => { /* broken pipe on exit */ });
    child.stderr.on('data', (d: Buffer) => this.onStderr(d.toString('utf8')));
    child.on('error', (e) => {
      this.log(`spawn error: ${e.message}`);
      this.setState({ state: 'error', error: { code: 'ffmpeg_missing', message: `Could not start ffmpeg: ${e.message}`, hint: 'Install ffmpeg or reinstall Fleet Tracker; see Diagnostics.' } });
    });
    child.on('exit', (code, signal) => this.onExit(child, code, signal));
  }

  private onStderr(text: string): void {
    this.stderrBuf += text;
    let idx: number;
    while ((idx = this.stderrBuf.indexOf('\n')) >= 0) {
      const raw = this.stderrBuf.slice(0, idx).replace(/\r$/, '');
      this.stderrBuf = this.stderrBuf.slice(idx + 1);
      this.onLine(raw);
    }
    if (this.stderrBuf.length > 65536) this.stderrBuf = '';
  }

  private progress: Record<string, string> = {};

  private onLine(line: string): void {
    const kv = /^([a-z_0-9]+)=(.*)$/.exec(line);
    if (kv) {
      this.progress[kv[1]!] = kv[2]!.trim();
      if (kv[1] === 'progress') this.onProgress();
      return;
    }
    const msg = line.replace(/^\[(info|warning|error|fatal|verbose|debug)\]\s*/, (_m, lvl: string) => `${lvl.toUpperCase()} `);
    if (/Opening '.*incoming.*\.ts' for writing/.test(line)) {
      this.deps.onSegmentRolled(this.camera.id);
      if (this.currentPlan?.record) this.setState({ recording: true });
      this.log(msg);
      return;
    }
    if (/Opening '.*index\d+\.ts(\.tmp)?' for writing|Opening '.*index\.m3u8(\.tmp)?' for writing/.test(line)) {
      if (!this.status.liveAvailable && /m3u8/.test(line)) this.setState({ liveAvailable: true });
      return; // too chatty to keep
    }
    const stream = /Stream #0:\d+.*: Video: (\w+)[^,]*,.*?(\d{2,5})x(\d{2,5})(?:.*?([\d.]+) fps)?/.exec(line);
    if (stream && !this.status.codec) {
      this.setState({ codec: stream[1]!, width: Number(stream[2]), height: Number(stream[3]), fps: stream[4] ? Number(stream[4]) : null });
    }
    if (/^\[(warning|error|fatal)\]/.test(line) || /error|fail|refused|unauthor|timed out/i.test(line) || /^\[info\]\s*(Input|Output|Stream|Duration)/.test(line)) {
      this.log(msg);
    }
  }

  private onProgress(): void {
    // Encoded outputs report frame=; stream copy only reports out_time_us. Either advancing means video is flowing.
    const frame = Number(this.progress.frame ?? -1);
    const outUs = Number(this.progress.out_time_us ?? Number.NaN);
    const kbps = /([\d.]+)kbits\/s/.exec(this.progress.bitrate ?? '');
    const fps = Number(this.progress.fps ?? 0);
    const advanced = frame > this.lastFrameCount || (Number.isFinite(outUs) && outUs > 0 && outUs > this.lastOutTimeUs);
    if (advanced) {
      const now = Date.now();
      const firstFrame = this.status.state !== 'online';
      this.lastFrameCount = Math.max(frame, this.lastFrameCount);
      if (Number.isFinite(outUs)) this.lastOutTimeUs = outUs;
      this.armStallTimer();
      this.setState({
        state: 'online', lastFrameAt: now, error: null,
        onlineSince: firstFrame ? now : this.status.onlineSince,
        bitrateKbps: kbps ? Math.round(Number(kbps[1])) : this.status.bitrateKbps,
        fps: fps > 0 ? Math.round(fps * 10) / 10 : this.status.fps,
        recording: !!this.currentPlan?.record,
      });
      if (firstFrame) {
        this.log('stream online');
        this.backoffMs = this.camera.reconnect.initialDelaySec * 1000;
      }
    }
  }

  private onExit(child: ChildProcessByStdio<Writable, Readable, Readable>, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = null;
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.motion?.flush();
    this.motion = null;
    this.deps.onSegmentRolled(this.camera.id); // finalize whatever was written
    this.log(`ffmpeg exited code=${code} signal=${signal}`);
    // Tell a connected phone to reconnect so a restarted pipeline picks it up again.
    if (this.isStdinInput) this.emit('ingest-ended');
    const tail = this.logRing.slice(-30).join('\n');
    const classified = classifyFfmpegError(tail);
    const wasDesired = this.desired;
    if (!wasDesired) {
      this.setState({ state: this.camera.enabled ? 'idle' : 'disabled', recording: false, liveAvailable: false, motionActive: false });
      return;
    }
    if (this.isStdinInput) {
      this.setState({ state: 'waiting', recording: false, liveAvailable: false, motionActive: false, deviceConnected: false });
      return;
    }
    const error = this.status.error ?? (code === 0
      ? { code: 'ended', message: 'The stream ended.', hint: 'Fleet Tracker will reconnect automatically.' }
      : classified
        ? { code: classified.code, message: classified.hint, hint: classified.hint }
        : { code: 'exited', message: `Stream process exited (code ${code ?? signal}).`, hint: 'See camera diagnostics log for details.' });
    this.setState({ state: 'offline', recording: false, liveAvailable: false, motionActive: false, error });
    this.scheduleRetry();
  }
}
