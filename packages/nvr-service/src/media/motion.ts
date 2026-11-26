import { EventEmitter } from 'node:events';

export const MOTION_W = 64;
export const MOTION_H = 36;
export const MOTION_FRAME_BYTES = MOTION_W * MOTION_H;

/**
 * Lightweight frame-difference motion detector operating on tiny grayscale
 * frames produced by ffmpeg (64x36). Cheap enough for 16 cameras; meant to
 * flag activity on the timeline and drive "record on motion", not to be an
 * analytics engine. Emits 'start' (ts) and 'end' (ts, peak).
 */
export class MotionDetector extends EventEmitter {
  private prev: Buffer | null = null;
  private pending: Buffer = Buffer.alloc(0);
  private active = false;
  private hits = 0;
  private lastMotionAt = 0;
  private peak = 0;
  private readonly pixelThreshold: number;
  private readonly areaThreshold: number;

  constructor(sensitivity: number, private readonly framesToTrigger: number, private readonly quietMs = 10_000) {
    super();
    const inv = (100 - Math.min(100, Math.max(1, sensitivity))) / 100;
    this.pixelThreshold = Math.round(12 + inv * 38);
    this.areaThreshold = 0.003 + inv * 0.05;
  }

  /** Feed raw bytes from ffmpeg's stdout (may contain partial frames). */
  push(chunk: Buffer, now = Date.now()): void {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (this.pending.length >= MOTION_FRAME_BYTES) {
      const frame = this.pending.subarray(0, MOTION_FRAME_BYTES);
      this.pending = this.pending.subarray(MOTION_FRAME_BYTES);
      this.frame(Buffer.from(frame), now);
    }
  }

  /** Fraction (0..1) of pixels that changed between two frames. */
  static changedFraction(a: Buffer, b: Buffer, pixelThreshold: number): number {
    let changed = 0;
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > pixelThreshold) changed++;
    return changed / a.length;
  }

  frame(f: Buffer, now = Date.now()): void {
    const prev = this.prev;
    this.prev = f;
    if (!prev) return;
    const frac = MotionDetector.changedFraction(prev, f, this.pixelThreshold);
    // Whole-scene change (lights switched, IR mode, auto-exposure) is not motion.
    const sceneChange = frac > 0.65;
    if (frac >= this.areaThreshold && !sceneChange) {
      this.hits++;
      this.peak = Math.max(this.peak, frac);
      if (this.hits >= this.framesToTrigger) {
        this.lastMotionAt = now;
        if (!this.active) {
          this.active = true;
          this.emit('start', now);
        }
      }
    } else {
      this.hits = 0;
    }
    this.checkQuiet(now);
  }

  checkQuiet(now = Date.now()): void {
    if (this.active && now - this.lastMotionAt > this.quietMs) {
      this.active = false;
      this.emit('end', now, this.peak);
      this.peak = 0;
    }
  }

  /** Close any open motion event (stream ended). */
  flush(now = Date.now()): void {
    if (this.active) {
      this.active = false;
      this.emit('end', now, this.peak);
    }
    this.prev = null;
    this.pending = Buffer.alloc(0);
  }

  get isActive(): boolean { return this.active; }
}
