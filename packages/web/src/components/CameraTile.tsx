import { useState } from 'react';
import type { Camera, CameraStatus, TimestampPosition } from '../lib/types';
import { formatDateTime, ago, type TimePrefs } from '../lib/time';
import { useNow } from '../lib/useAsync';
import { LivePlayer } from './LivePlayer';
import { RecBadge, StateBadge } from './ui';

interface Props {
  camera: Camera;
  status: CameraStatus | undefined;
  prefs: TimePrefs & { timestampPosition: TimestampPosition };
  onOpen?: () => void;
  large?: boolean;
}

/** A camera tile: video + name + local timestamp + state/recording indicators. */
export function CameraTile({ camera, status, prefs, onOpen, large }: Props) {
  const now = useNow(1000);
  const [frameTime, setFrameTime] = useState<number | null>(null);
  const state = camera.enabled ? status?.state ?? 'connecting' : 'disabled';
  const streaming = camera.enabled && state === 'online';
  // Prefer the capture time carried in the stream; fall back to the local clock.
  const shownTime = frameTime && Math.abs(now - frameTime) < 60_000 ? frameTime : now;
  const placeholder = !streaming ? (
    <div className="tile-placeholder">
      <StateBadge state={state} />
      <div className="tile-placeholder-text">
        {state === 'disabled' && 'Camera is disabled.'}
        {state === 'connecting' && 'Connecting to camera…'}
        {state === 'waiting' && 'Waiting for the phone to connect. Open the Fleet Tracker camera app on the phone.'}
        {(state === 'offline' || state === 'error') && (status?.error?.message ?? 'No video.')}
        {state === 'idle' && 'Not running.'}
      </div>
      {(state === 'offline' || state === 'error') && (
        <div className="hint">Last frame: {ago(status?.lastFrameAt ?? null, now)}{status?.nextRetryAt ? ` · retrying in ${Math.max(0, Math.round((status.nextRetryAt - now) / 1000))}s` : ''}</div>
      )}
    </div>
  ) : null;

  return (
    <div className={`tile ${large ? 'tile-large' : ''} state-${state}`} onDoubleClick={onOpen}>
      {streaming ? <LivePlayer cameraId={camera.id} enabled={streaming} onFrameTime={setFrameTime} /> : placeholder}
      <div className={`tile-overlay pos-${prefs.timestampPosition}`}>
        <div className="tile-name">{camera.name}</div>
        <div className="tile-time" title={frameTime ? 'Time the frame was received by the NVR' : 'Current time (no frame timestamp yet)'}>{formatDateTime(shownTime, prefs)}</div>
      </div>
      <div className="tile-badges">
        {status?.motionActive && <span className="badge motion">Motion</span>}
        <RecBadge status={camera.enabled ? status : null} />
        {streaming && <StateBadge state="online" />}
      </div>
      {onOpen && <button className="tile-open" onClick={onOpen} aria-label={`Open ${camera.name}`}>⤢</button>}
    </div>
  );
}
