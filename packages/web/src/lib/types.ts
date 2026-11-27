export type Role = 'admin' | 'operator' | 'viewer';
export type WorkerState = 'disabled' | 'idle' | 'waiting' | 'connecting' | 'online' | 'offline' | 'error';
export type CameraKind = 'rtsp' | 'onvif' | 'uvc' | 'android' | 'dvr';
export type TimestampPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface CameraStatus {
  cameraId: number; state: WorkerState; recording: boolean; recordingBlockedReason: string | null; lastFrameAt: number | null;
  onlineSince: number | null; error: { code: string; message: string; hint: string } | null; codec: string | null; width: number | null;
  height: number | null; fps: number | null; bitrateKbps: number | null; restarts: number; nextRetryAt: number | null; motionActive: boolean;
  liveAvailable: boolean; deviceConnected?: boolean;
}

export interface Source {
  url?: string; transport: 'tcp' | 'udp' | 'auto'; xaddr?: string; profileToken?: string; profileName?: string; channel?: string;
  deviceInfo?: Record<string, string>; device?: string; width?: number; height?: number; fps?: number; inputFormat?: string;
  lens?: 'back' | 'front'; bitrateKbps?: number; videoMode: 'copy' | 'transcode'; transcodeBitrateKbps: number; transcodeMaxWidth: number;
}

export interface ScheduleWindow { day: number; start: string; end: string }
export interface MotionConfig { enabled: boolean; sensitivity: number; keyframesOnly: boolean; paddingSeconds: number }
export interface ReconnectConfig { initialDelaySec: number; maxDelaySec: number; stallTimeoutSec: number }

export interface Camera {
  id: number; name: string; description: string; labels: string[]; kind: CameraKind; enabled: boolean;
  recordMode: 'continuous' | 'schedule' | 'motion' | 'off'; retentionDays: number; segmentSeconds: number;
  motion: MotionConfig; schedule: ScheduleWindow[]; sortOrder: number; status: CameraStatus | null;
  source?: Source; reconnect?: ReconnectConfig; hasCredentials?: boolean; username?: string | null;
}

export interface Me {
  user: { id: number; username: string; displayName: string; role: Role; allCameras: boolean; cameraIds: number[] };
  csrf: string;
  preferences: { timezone: string; hour12: boolean; timestampPosition: TimestampPosition; showTimezoneName: boolean; layout: '1' | '4' | '9' | '16' };
  access: { via: 'loopback' | 'lan' | 'relay'; canAdminister: boolean };
}

export interface Alert {
  id: number; level: 'info' | 'warning' | 'critical'; code: string; cameraId: number | null; message: string;
  createdAt: number; updatedAt: number; resolvedAt: number | null; acknowledgedAt: number | null; occurrences: number;
}

export interface Segment { id: number; startMs: number; endMs: number; sizeBytes: number; codec: string; width: number; height: number; hasMotion: boolean }
export interface CamEvent { id: number; type: string; startMs: number; endMs: number | null }

export interface ExportJob {
  id: number; cameraId: number; startMs: number; endMs: number; overlay: boolean; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  progress: number; relPath: string | null; sizeBytes: number | null; error: string | null; createdAt: number; finishedAt: number | null;
}

export interface User {
  id: number; username: string; displayName: string; role: Role; allCameras: boolean; disabled: boolean; cameraIds: number[];
  createdAt: number; lastLoginAt: number | null;
}
