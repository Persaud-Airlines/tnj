import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { SecretBox } from '../security/secrets.js';
import { MAX_CAMERAS, MAX_RETENTION_DAYS, MAX_SEGMENT_SECONDS, MIN_RETENTION_DAYS, MIN_SEGMENT_SECONDS } from '../util/constants.js';
import { parseHhMm } from '../time/tz.js';

export const CameraKind = z.enum(['rtsp', 'onvif', 'uvc', 'android', 'dvr']);
export type CameraKind = z.infer<typeof CameraKind>;

const rtspUrl = z.string().max(2048).refine((u) => {
  try {
    const p = new URL(u);
    return ['rtsp:', 'rtsps:', 'http:', 'https:'].includes(p.protocol) && !p.username && !p.password;
  } catch {
    return false;
  }
}, 'Must be an rtsp:// (or http(s)://) URL without embedded credentials — enter the username and password separately.');

export const SourceSchema = z.object({
  /** RTSP/HTTP stream URL, without credentials (rtsp, dvr, resolved onvif). */
  url: rtspUrl.optional(),
  transport: z.enum(['tcp', 'udp', 'auto']).default('tcp'),
  /** ONVIF device service address, e.g. http://192.168.1.20/onvif/device_service */
  xaddr: z.string().url().max(2048).optional(),
  profileToken: z.string().max(256).optional(),
  profileName: z.string().max(256).optional(),
  /** DVR/NVR channel label or number, informational. */
  channel: z.string().max(64).optional(),
  deviceInfo: z.record(z.string()).optional(),
  /** UVC: DirectShow device name (Windows) or /dev/videoN (Linux). */
  device: z.string().max(512).optional(),
  width: z.number().int().min(160).max(7680).optional(),
  height: z.number().int().min(120).max(4320).optional(),
  fps: z.number().int().min(1).max(60).optional(),
  /** UVC input pixel format / codec, e.g. mjpeg or yuyv422. */
  inputFormat: z.string().max(32).optional(),
  /** Android: requested lens and bitrate. */
  lens: z.enum(['back', 'front']).optional(),
  bitrateKbps: z.number().int().min(200).max(20000).optional(),
  /** 'copy' keeps the camera's H.264 as-is; 'transcode' re-encodes to H.264 (CPU cost). */
  videoMode: z.enum(['copy', 'transcode']).default('copy'),
  transcodeBitrateKbps: z.number().int().min(200).max(20000).default(2500),
  transcodeMaxWidth: z.number().int().min(320).max(3840).default(1920),
});
export type Source = z.infer<typeof SourceSchema>;

export const ScheduleSchema = z.array(z.object({
  day: z.number().int().min(0).max(6),
  start: z.string().refine((s) => { try { parseHhMm(s); return true; } catch { return false; } }, 'HH:MM'),
  end: z.string().refine((s) => { try { parseHhMm(s); return true; } catch { return false; } }, 'HH:MM'),
})).max(64);

export const MotionSchema = z.object({
  enabled: z.boolean().default(false),
  /** 1 (least sensitive) … 100 (most sensitive). */
  sensitivity: z.number().int().min(1).max(100).default(50),
  /** Decode keyframes only: much cheaper, coarser (one sample per GOP). */
  keyframesOnly: z.boolean().default(true),
  /** Seconds kept around motion when record_mode = motion. */
  paddingSeconds: z.number().int().min(0).max(600).default(30),
});
export type MotionConfig = z.infer<typeof MotionSchema>;

export const ReconnectSchema = z.object({
  initialDelaySec: z.number().min(1).max(60).default(2),
  maxDelaySec: z.number().min(5).max(600).default(60),
  /** Restart the stream if no frames arrive for this long. */
  stallTimeoutSec: z.number().min(5).max(300).default(20),
});
export type ReconnectConfig = z.infer<typeof ReconnectSchema>;

export const CredentialsSchema = z.object({
  username: z.string().max(256),
  password: z.string().max(1024),
});
export type Credentials = z.infer<typeof CredentialsSchema>;

export const CameraInput = z.object({
  name: z.string().trim().min(1).max(64),
  description: z.string().max(500).default(''),
  labels: z.array(z.string().trim().min(1).max(32)).max(10).default([]),
  kind: CameraKind,
  enabled: z.boolean().default(true),
  source: SourceSchema,
  /** undefined = keep existing; null = clear; object = replace */
  credentials: CredentialsSchema.nullable().optional(),
  recordMode: z.enum(['continuous', 'schedule', 'motion', 'off']).default('continuous'),
  schedule: ScheduleSchema.default([]),
  motion: MotionSchema.default({}),
  retentionDays: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS).default(14),
  segmentSeconds: z.number().int().min(MIN_SEGMENT_SECONDS).max(MAX_SEGMENT_SECONDS).default(300),
  reconnect: ReconnectSchema.default({}),
});
export type CameraInput = z.infer<typeof CameraInput>;

export interface Camera {
  id: number;
  name: string;
  description: string;
  labels: string[];
  kind: CameraKind;
  enabled: boolean;
  source: Source;
  hasCredentials: boolean;
  recordMode: CameraInput['recordMode'];
  schedule: z.infer<typeof ScheduleSchema>;
  motion: MotionConfig;
  retentionDays: number;
  segmentSeconds: number;
  reconnect: ReconnectConfig;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

interface CameraRow {
  id: number; name: string; description: string; labels: string; kind: CameraKind; enabled: number;
  source: string; secret_enc: string | null; record_mode: Camera['recordMode']; schedule: string; motion: string;
  retention_days: number; segment_seconds: number; reconnect: string; sort_order: number; created_at: number; updated_at: number;
}

export class CameraLimitError extends Error {
  constructor() {
    super(`DE-TECH-TIVE Fleet Tracker supports up to ${MAX_CAMERAS} cameras. Remove or reuse an existing camera before adding another.`);
  }
}

export function validateSourceForKind(kind: CameraKind, s: Source): string | null {
  switch (kind) {
    case 'rtsp':
      return s.url ? null : 'An RTSP stream URL is required.';
    case 'onvif':
      return s.xaddr && s.profileToken ? null : 'Select an ONVIF device and media profile.';
    case 'dvr':
      return s.url || (s.xaddr && s.profileToken) ? null : 'Provide the channel stream URL, or select an ONVIF profile for the channel.';
    case 'uvc':
      return s.device ? null : 'Select a USB camera.';
    case 'android':
      return null;
  }
}

export class CameraRepo {
  constructor(private readonly db: Db, private readonly box: SecretBox) {}

  private toCamera(r: CameraRow): Camera {
    return {
      id: r.id, name: r.name, description: r.description, labels: JSON.parse(r.labels) as string[], kind: r.kind,
      enabled: !!r.enabled, source: SourceSchema.parse(JSON.parse(r.source)), hasCredentials: !!r.secret_enc,
      recordMode: r.record_mode, schedule: ScheduleSchema.parse(JSON.parse(r.schedule)), motion: MotionSchema.parse(JSON.parse(r.motion)),
      retentionDays: r.retention_days, segmentSeconds: r.segment_seconds, reconnect: ReconnectSchema.parse(JSON.parse(r.reconnect)),
      sortOrder: r.sort_order, createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  list(): Camera[] {
    return this.db.all<CameraRow>('SELECT * FROM cameras ORDER BY sort_order, id').map((r) => this.toCamera(r));
  }

  get(id: number): Camera | undefined {
    const r = this.db.get<CameraRow>('SELECT * FROM cameras WHERE id = ?', id);
    return r ? this.toCamera(r) : undefined;
  }

  count(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cameras')?.n ?? 0;
  }

  /** Decrypted credentials — only for building stream connections, never for API output. */
  credentials(id: number): Credentials | null {
    const r = this.db.get<{ secret_enc: string | null }>('SELECT secret_enc FROM cameras WHERE id = ?', id);
    if (!r?.secret_enc) return null;
    return CredentialsSchema.parse(JSON.parse(this.box.decrypt(r.secret_enc, `camera:${id}`)));
  }

  credentialUsername(id: number): string | null {
    return this.credentials(id)?.username ?? null;
  }

  create(input: CameraInput): Camera {
    return this.db.tx(() => {
      if (this.count() >= MAX_CAMERAS) throw new CameraLimitError();
      const now = Date.now();
      const maxOrder = this.db.get<{ m: number | null }>('SELECT MAX(sort_order) AS m FROM cameras')?.m ?? 0;
      const { lastInsertRowid: id } = this.db.run(
        `INSERT INTO cameras (name, description, labels, kind, enabled, source, record_mode, schedule, motion, retention_days, segment_seconds, reconnect, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.name, input.description, JSON.stringify(input.labels), input.kind, input.enabled ? 1 : 0, JSON.stringify(input.source),
        input.recordMode, JSON.stringify(input.schedule), JSON.stringify(input.motion), input.retentionDays, input.segmentSeconds,
        JSON.stringify(input.reconnect), maxOrder + 1, now, now,
      );
      if (input.credentials) this.setCredentials(id, input.credentials);
      return this.get(id)!;
    });
  }

  update(id: number, input: CameraInput): Camera {
    const now = Date.now();
    this.db.run(
      `UPDATE cameras SET name=?, description=?, labels=?, kind=?, enabled=?, source=?, record_mode=?, schedule=?, motion=?, retention_days=?, segment_seconds=?, reconnect=?, updated_at=? WHERE id=?`,
      input.name, input.description, JSON.stringify(input.labels), input.kind, input.enabled ? 1 : 0, JSON.stringify(input.source),
      input.recordMode, JSON.stringify(input.schedule), JSON.stringify(input.motion), input.retentionDays, input.segmentSeconds,
      JSON.stringify(input.reconnect), now, id,
    );
    if (input.credentials === null) this.db.run('UPDATE cameras SET secret_enc = NULL WHERE id = ?', id);
    else if (input.credentials) this.setCredentials(id, input.credentials);
    return this.get(id)!;
  }

  setEnabled(id: number, enabled: boolean): void {
    this.db.run('UPDATE cameras SET enabled = ?, updated_at = ? WHERE id = ?', enabled ? 1 : 0, Date.now(), id);
  }

  setSource(id: number, source: Source): void {
    this.db.run('UPDATE cameras SET source = ?, updated_at = ? WHERE id = ?', JSON.stringify(source), Date.now(), id);
  }

  reorder(ids: number[]): void {
    this.db.tx(() => ids.forEach((id, i) => this.db.run('UPDATE cameras SET sort_order = ? WHERE id = ?', i + 1, id)));
  }

  setCredentials(id: number, c: Credentials): void {
    this.db.run('UPDATE cameras SET secret_enc = ? WHERE id = ?', this.box.encrypt(JSON.stringify(c), `camera:${id}`), id);
  }

  delete(id: number): void {
    this.db.run('DELETE FROM cameras WHERE id = ?', id);
  }
}
