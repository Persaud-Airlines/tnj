import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { del, get, post, errorMessage } from '../lib/api';
import { useMe } from '../lib/auth';
import { useLive } from '../lib/live';
import type { CamEvent, ExportJob, Segment } from '../lib/types';
import { addLocalDays, formatBytes, formatDateTime, formatDuration, formatTime, fromDateInput, localParts, startOfLocalDay, timeOnDay, toDateInput } from '../lib/time';
import { Timeline } from '../components/Timeline';
import { Banner, Empty, Field, ProgressBar, Spinner, Toggle } from '../components/ui';

function hhmmss(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}:${String(p.s).padStart(2, '0')}`;
}

export function RecordingsPage() {
  const me = useMe();
  const prefs = me.preferences;
  const tz = prefs.timezone;
  const { cameras } = useLive();
  const [params, setParams] = useSearchParams();
  const cameraId = Number(params.get('camera')) || cameras[0]?.id || 0;
  const [dayStart, setDayStart] = useState(() => startOfLocalDay(Date.now(), tz));
  const dayEnd = useMemo(() => addLocalDays(dayStart, 1, tz), [dayStart, tz]);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [events, setEvents] = useState<CamEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState<{ seg: Segment; offset: number } | null>(null);
  const [wall, setWall] = useState<number | null>(null);
  const [token, setToken] = useState<{ cam: number; token: string; exp: number } | null>(null);
  const [zoom, setZoom] = useState<24 | 6 | 1>(24);
  const videoRef = useRef<HTMLVideoElement>(null);
  const camera = cameras.find((c) => c.id === cameraId);

  const load = useCallback(async () => {
    if (!cameraId) return;
    setLoading(true);
    try {
      const r = await get<{ segments: Segment[]; events: CamEvent[] }>(`/api/recordings?cameraId=${cameraId}&from=${dayStart}&to=${dayEnd}`);
      setSegments(r.segments);
      setEvents(r.events);
      setError(null);
    } catch (e) { setError(errorMessage(e)); } finally { setLoading(false); }
  }, [cameraId, dayStart, dayEnd]);

  useEffect(() => { void load(); }, [load]);

  const ensureToken = useCallback(async (cam: number) => {
    if (token && token.cam === cam && token.exp - Date.now() > 120_000) return token.token;
    const r = await post<{ token: string; expiresAt: number }>(`/api/cameras/${cam}/stream-token`, { scope: 'rec' });
    setToken({ cam, token: r.token, exp: r.expiresAt });
    return r.token;
  }, [token]);

  const playAt = useCallback(async (t: number, segs = segments) => {
    const seg = segs.find((s) => s.endMs > t && s.startMs <= t) ?? segs.find((s) => s.startMs > t);
    if (!seg) { setError('No footage at or after that time on this day.'); return; }
    setError(null);
    await ensureToken(cameraId);
    setCurrent({ seg, offset: Math.max(0, (t - seg.startMs) / 1000) });
    setWall(Math.max(t, seg.startMs));
  }, [segments, ensureToken, cameraId]);

  // Keep playback position when switching cameras.
  const switchCamera = async (id: number) => {
    const keep = wall;
    setParams({ camera: String(id) });
    setCurrent(null);
    if (keep) {
      const r = await get<{ segments: Segment[]; events: CamEvent[] }>(`/api/recordings?cameraId=${id}&from=${dayStart}&to=${dayEnd}`);
      setSegments(r.segments);
      setEvents(r.events);
      const seg = r.segments.find((s) => s.endMs > keep && s.startMs <= keep);
      if (seg) {
        const tk = await post<{ token: string; expiresAt: number }>(`/api/cameras/${id}/stream-token`, { scope: 'rec' });
        setToken({ cam: id, token: tk.token, exp: tk.expiresAt });
        setCurrent({ seg, offset: (keep - seg.startMs) / 1000 });
      } else setError('The selected camera has no footage at this time.');
    }
  };

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !current) return;
    const onMeta = () => { v.currentTime = current.offset; void v.play().catch(() => undefined); };
    v.addEventListener('loadedmetadata', onMeta, { once: true });
    return () => v.removeEventListener('loadedmetadata', onMeta);
  }, [current]);

  const onEnded = () => {
    if (!current) return;
    const next = segments.find((s) => s.startMs >= current.seg.endMs - 1000 && s.id !== current.seg.id);
    if (next) void playAt(next.startMs);
  };

  if (!cameras.length) return <Empty title="No cameras available" />;
  // Zoomed view window inside the selected local day, centred on the playhead (or latest footage).
  const center = wall ?? segments.at(-1)?.endMs ?? Math.min(Date.now(), dayEnd);
  const half = (zoom * 3600_000) / 2;
  const viewStart = zoom === 24 ? dayStart : Math.max(dayStart, Math.min(center - half, dayEnd - 2 * half));
  const viewEnd = zoom === 24 ? dayEnd : Math.min(dayEnd, viewStart + 2 * half);
  const src = current && token ? `/api/recordings/${current.seg.id}/media?st=${encodeURIComponent(token.token)}` : undefined;
  const recordedMs = segments.reduce((a, s) => a + (Math.min(s.endMs, dayEnd) - Math.max(s.startMs, dayStart)), 0);

  return (
    <div className="recordings">
      <div className="toolbar">
        <h1>Recordings</h1>
        <select value={cameraId} onChange={(e) => void switchCamera(Number(e.target.value))} aria-label="Camera">
          {cameras.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <button className="btn" onClick={() => setDayStart(addLocalDays(dayStart, -1, tz))} aria-label="Previous day">‹</button>
        <input type="date" value={toDateInput(dayStart, tz)} max={toDateInput(Date.now(), tz)} onChange={(e) => { const d = fromDateInput(e.target.value, tz); if (d) setDayStart(d); }} aria-label="Day" />
        <button className="btn" disabled={dayEnd > Date.now()} onClick={() => setDayStart(addLocalDays(dayStart, 1, tz))} aria-label="Next day">›</button>
        <span className="muted">{tz} · {formatDuration(recordedMs)} recorded{(dayEnd - dayStart) !== 86_400_000 ? ` · ${(dayEnd - dayStart) / 3600_000}-hour day (DST)` : ''}</span>
        <div className="seg" role="group" aria-label="Timeline zoom">
          {([24, 6, 1] as const).map((z) => <button key={z} className={zoom === z ? 'active' : ''} aria-pressed={zoom === z} onClick={() => setZoom(z)}>{z} h</button>)}
        </div>
        <button className="btn" onClick={() => void load()}>Refresh</button>
      </div>
      {error && <Banner level="warning">{error}</Banner>}
      {loading && !segments.length ? <Spinner /> : (
        <Timeline dayStart={viewStart} dayEnd={viewEnd} segments={segments} events={events} playhead={wall} prefs={prefs} onSeek={(t) => void playAt(t)} />
      )}
      {!loading && !segments.length && <Empty title="No footage on this day">Recordings older than the camera's retention ({camera?.retentionDays ?? '?'} days) are removed automatically.</Empty>}
      <div className="playback">
        <div className="player playback-player">
          {src ? (
            <video
              ref={videoRef}
              key={src}
              src={src}
              controls
              playsInline
              onTimeUpdate={(e) => current && setWall(current.seg.startMs + e.currentTarget.currentTime * 1000)}
              onEnded={onEnded}
              onError={() => { setToken(null); setError('Playback failed (file removed by retention, or access expired). Click the timeline to retry.'); }}
            />
          ) : <div className="player-msg">Select a time on the timeline to play.</div>}
          {current && wall && (
            <div className={`tile-overlay pos-${prefs.timestampPosition}`}>
              <div className="tile-name">{camera?.name}</div>
              <div className="tile-time">{formatDateTime(wall, prefs)}</div>
            </div>
          )}
        </div>
        <div className="playback-side">
          {current && (
            <div className="card">
              <h3>Segment</h3>
              <div className="facts compact">
                <div><span>From</span>{formatTime(current.seg.startMs, prefs)}</div>
                <div><span>To</span>{formatTime(current.seg.endMs, prefs)}</div>
                <div><span>Video</span>{current.seg.codec.toUpperCase()} {current.seg.width}×{current.seg.height}</div>
                <div><span>Size</span>{formatBytes(current.seg.sizeBytes)}</div>
              </div>
              <div className="row">
                <button className="btn small" onClick={() => void playAt(current.seg.startMs - 1000)}>‹ Previous</button>
                <button className="btn small" onClick={() => void playAt(current.seg.endMs + 1)}>Next ›</button>
              </div>
            </div>
          )}
          {me.user.role !== 'viewer' && camera && <ExportPanel cameraId={camera.id} dayStart={dayStart} wall={wall} tz={tz} />}
          {me.user.role === 'admin' && me.access.canAdminister && camera && segments.length > 0 && <DeleteFootage cameraId={camera.id} dayStart={dayStart} dayEnd={dayEnd} tz={tz} onDone={load} />}
        </div>
      </div>
    </div>
  );
}

function ExportPanel({ cameraId, dayStart, wall, tz }: { cameraId: number; dayStart: number; wall: number | null; tz: string }) {
  const me = useMe();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [overlay, setOverlay] = useState(true);
  const [jobs, setJobs] = useState<ExportJob[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const refresh = useCallback(async () => { try { setJobs(await get<ExportJob[]>('/api/exports')); } catch { /* ignore */ } }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (!jobs.some((j) => j.status === 'queued' || j.status === 'running')) return;
    const t = window.setInterval(() => void refresh(), 1500);
    return () => window.clearInterval(t);
  }, [jobs, refresh]);
  const useCurrent = () => {
    if (!wall) return;
    setFrom(hhmmss(wall, tz));
    setTo(hhmmss(wall + 60_000, tz));
  };
  return (
    <div className="card">
      <h3>Export clip</h3>
      <div className="grid2">
        <Field label="Start (local)"><input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="HH:MM:SS" /></Field>
        <Field label="End (local)"><input value={to} onChange={(e) => setTo(e.target.value)} placeholder="HH:MM:SS" /></Field>
      </div>
      <div className="row">
        <button className="btn small" disabled={!wall} onClick={useCurrent}>Use playback position (+1 min)</button>
      </div>
      <Toggle checked={overlay} onChange={setOverlay} label="Burn in camera name and timestamp (re-encodes; slower)" />
      {err && <Banner level="critical">{err}</Banner>}
      <button className="btn primary" onClick={async () => {
        setErr(null);
        const a = timeOnDay(dayStart, from, tz);
        let b = timeOnDay(dayStart, to, tz);
        if (a === null || b === null) { setErr('Enter times as HH:MM or HH:MM:SS.'); return; }
        if (b <= a) b = addLocalDays(dayStart, 1, tz) + (b - dayStart); // crosses midnight
        try { await post('/api/exports', { cameraId, startMs: a, endMs: b, overlay }); await refresh(); } catch (e) { setErr(errorMessage(e)); }
      }}>Export MP4</button>
      {jobs.length > 0 && (
        <ul className="jobs">
          {jobs.slice(0, 6).map((j) => (
            <li key={j.id}>
              <div className="job-head">
                <span>{formatDateTime(j.startMs, me.preferences, false)} · {formatDuration(j.endMs - j.startMs)}</span>
                <span className={`badge job-${j.status}`}>{j.status}</span>
              </div>
              {(j.status === 'running' || j.status === 'queued') && <ProgressBar value={j.progress} />}
              {j.status === 'failed' && <div className="field-error">{j.error}</div>}
              <div className="row">
                {j.status === 'done' && <button className="btn small" onClick={async () => {
                  const t = await post<{ token: string }>(`/api/exports/${j.id}/token`);
                  window.location.href = `/api/exports/${j.id}/download?st=${encodeURIComponent(t.token)}`;
                }}>Download ({formatBytes(j.sizeBytes ?? 0)})</button>}
                <button className="btn small ghost" onClick={async () => { await del(`/api/exports/${j.id}`); await refresh(); }}>{j.status === 'running' || j.status === 'queued' ? 'Cancel' : 'Remove'}</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DeleteFootage({ cameraId, dayStart, dayEnd, tz, onDone }: { cameraId: number; dayStart: number; dayEnd: number; tz: string; onDone: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="card danger-zone">
      <h3>Delete footage</h3>
      {!open ? <button className="btn danger small" onClick={() => setOpen(true)}>Delete this day's footage…</button> : (
        <div className="stack">
          <p>Permanently delete all recordings for {toDateInput(dayStart, tz)} on this camera. This cannot be undone and is written to the audit log.</p>
          <Field label={<>Type <strong>DELETE</strong> to confirm</>}><input value={typed} onChange={(e) => setTyped(e.target.value)} /></Field>
          <div className="row">
            <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn danger" disabled={typed !== 'DELETE'} onClick={async () => {
              const r = await del<{ deleted: number; bytes: number }>(`/api/recordings?cameraId=${cameraId}&from=${dayStart}&to=${dayEnd}&confirm=DELETE`);
              setMsg(`Deleted ${r.deleted} segments (${formatBytes(r.bytes)}).`);
              setOpen(false); setTyped('');
              await onDone();
            }}>Delete</button>
          </div>
        </div>
      )}
      {msg && <Banner level="ok">{msg}</Banner>}
    </div>
  );
}
