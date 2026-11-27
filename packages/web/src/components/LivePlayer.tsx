import Hls from 'hls.js';
import { useEffect, useRef, useState } from 'react';
import { post } from '../lib/api';

interface Props {
  cameraId: number;
  /** Only connect when the camera reports it is streaming. */
  enabled: boolean;
  muted?: boolean;
  /** Receives the wall-clock (UTC ms) of the frame on screen, from EXT-X-PROGRAM-DATE-TIME. */
  onFrameTime?: (ms: number | null) => void;
  className?: string;
}

const TOKEN_REFRESH_MS = 4 * 60_000;

/**
 * One isolated HLS player per camera tile. Failures retry with backoff and
 * never affect other tiles. The short-lived stream token is refreshed in the
 * background and injected into every playlist/segment request.
 */
export function LivePlayer({ cameraId, enabled, onFrameTime, className }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(true);
  const frameCb = useRef(onFrameTime);
  frameCb.current = onFrameTime;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !enabled) return;
    let token = '';
    let hls: Hls | null = null;
    let disposed = false;
    let retryMs = 2000;
    let retryTimer: number | undefined;
    let lastPdt: { pdt: number; start: number } | null = null;

    const fetchToken = async () => {
      const r = await post<{ token: string }>(`/api/cameras/${cameraId}/stream-token`, { scope: 'live' });
      token = r.token;
    };
    const withToken = (url: string) => {
      const u = new URL(url, window.location.href);
      u.searchParams.set('st', token);
      return u.toString();
    };
    const onTime = () => {
      if (!lastPdt || !frameCb.current) return;
      frameCb.current(lastPdt.pdt + (video.currentTime - lastPdt.start) * 1000);
    };
    video.addEventListener('timeupdate', onTime);
    const onPlaying = () => { setWaiting(false); setError(null); retryMs = 2000; };
    const onWaiting = () => setWaiting(true);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('waiting', onWaiting);

    const scheduleRetry = (msg: string) => {
      setError(msg);
      hls?.destroy();
      hls = null;
      window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => void start(), retryMs);
      retryMs = Math.min(retryMs * 2, 30000);
    };

    const start = async () => {
      if (disposed) return;
      try {
        await fetchToken();
      } catch (e) {
        scheduleRetry((e as Error).message);
        return;
      }
      if (disposed) return;
      const src = `/api/live/${cameraId}/index.m3u8`;
      if (Hls.isSupported()) {
        hls = new Hls({
          liveSyncDurationCount: 2,
          liveMaxLatencyDurationCount: 5,
          maxBufferLength: 10,
          backBufferLength: 10,
          lowLatencyMode: false,
          enableWorker: true,
          xhrSetup: (xhr, url) => { xhr.open('GET', withToken(url), true); },
        });
        hls.on(Hls.Events.FRAG_CHANGED, (_e, d) => {
          lastPdt = d.frag.programDateTime ? { pdt: d.frag.programDateTime, start: d.frag.start } : null;
        });
        hls.on(Hls.Events.ERROR, (_e, d) => {
          if (!d.fatal) return;
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR) { hls?.recoverMediaError(); return; }
          const code = d.response?.code;
          scheduleRetry(code === 401 || code === 403 ? 'Access expired — reconnecting…' : code === 404 ? 'Waiting for video…' : 'Stream interrupted — reconnecting…');
        });
        hls.loadSource(src);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        // Native HLS (Safari): token is carried in the URL; segment URIs are tokenized by the server.
        video.src = withToken(src);
        video.onerror = () => scheduleRetry('Stream interrupted — reconnecting…');
      } else {
        setError('This browser cannot play live video (no Media Source Extensions).');
        return;
      }
      video.play().catch(() => { /* autoplay policies: muted video normally allowed */ });
    };

    const refreshTimer = window.setInterval(() => { void fetchToken().catch(() => undefined); }, TOKEN_REFRESH_MS);
    const onVis = () => {
      if (document.hidden) hls?.stopLoad();
      else hls?.startLoad(-1);
    };
    document.addEventListener('visibilitychange', onVis);
    void start();

    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(refreshTimer);
      document.removeEventListener('visibilitychange', onVis);
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('waiting', onWaiting);
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
      frameCb.current?.(null);
    };
  }, [cameraId, enabled]);

  return (
    <div className={`player ${className ?? ''}`}>
      <video ref={videoRef} muted playsInline autoPlay disablePictureInPicture aria-label="Live video" />
      {enabled && waiting && !error && <div className="player-msg">Connecting…</div>}
      {enabled && error && <div className="player-msg">{error}</div>}
    </div>
  );
}
