import { useEffect, useState } from 'react';
import { get, post, put, errorMessage } from '../lib/api';
import { useMe } from '../lib/auth';
import { useAsync } from '../lib/useAsync';
import { ago, formatBytes, formatDateTime } from '../lib/time';
import { Banner, Field, ProgressBar, Spinner } from '../components/ui';

interface StorageInfo {
  settings: { root: string; warnFreeGB: number; minFreeGB: number; lowSpacePolicy: 'delete-oldest' | 'stop-recording' };
  health: { available: boolean; unavailableReason: string | null; totalBytes: number; freeBytes: number; state: string; recordingSuspended: boolean; lastCleanupAt: number; lastCleanup: { expired: number; expiredBytes: number; lowSpace: number; lowSpaceBytes: number; motionPruned: number } };
  footageBytes: number; exportsBytes: number;
  estimate: { bytesPerDay: number; projectedDays: number | null };
  finalizer: { finalized: number; damaged: number; pending: number; lastFinalizedAt: number; lastError: string };
  cameras: { id: number; name: string; retentionDays: number; recordMode: string; segments: number; bytes: number; oldest: number | null; newest: number | null; bytesPerDay: number; neededBytes: number; recording: boolean; recordingBlockedReason: string | null }[];
  orphanCameraIds: number[];
}

const GB = 1024 ** 3;

export function StoragePage() {
  const me = useMe();
  const { data, error, reload } = useAsync(() => get<StorageInfo>('/api/storage'), []);
  const [form, setForm] = useState<StorageInfo['settings'] | null>(null);
  const [msg, setMsg] = useState<{ level: 'ok' | 'critical'; text: string } | null>(null);
  const canAdmin = me.access.canAdminister;
  useEffect(() => { if (data && !form) setForm(data.settings); }, [data, form]);
  useEffect(() => { const t = window.setInterval(reload, 15000); return () => window.clearInterval(t); }, [reload]);
  if (error) return <Banner level="critical">{error}</Banner>;
  if (!data || !form) return <Spinner />;
  const h = data.health;
  const used = h.totalBytes - h.freeBytes;
  const level = h.state === 'critical' || h.state === 'unavailable' ? 'critical' : h.state === 'warning' ? 'warning' : 'ok';
  const needed = data.cameras.reduce((a, c) => a + c.neededBytes, 0);
  const budget = h.freeBytes + data.footageBytes - data.settings.minFreeGB * GB;

  return (
    <div className="storage">
      <div className="toolbar"><h1>Storage</h1></div>
      {!h.available && <Banner level="critical">{h.unavailableReason} Recording is paused until it is available.</Banner>}
      {h.recordingSuspended && <Banner level="critical">Recording is paused because free space is below {data.settings.minFreeGB} GB.</Banner>}
      <div className="cards">
        <div className="card">
          <h3>Disk</h3>
          <div className="big">{formatBytes(h.freeBytes)} free</div>
          <ProgressBar value={h.totalBytes ? used / h.totalBytes : 0} level={level} />
          <div className="hint">{formatBytes(used)} used of {formatBytes(h.totalBytes)} · {data.settings.root}</div>
          <div className="hint">Warn below {data.settings.warnFreeGB} GB · act below {data.settings.minFreeGB} GB ({data.settings.lowSpacePolicy === 'delete-oldest' ? 'delete oldest footage early' : 'stop recording'})</div>
        </div>
        <div className="card">
          <h3>Footage</h3>
          <div className="big">{formatBytes(data.footageBytes)}</div>
          <div className="hint">Exports: {formatBytes(data.exportsBytes)}</div>
          <div className="hint">Recording rate: {formatBytes(data.estimate.bytesPerDay)}/day (last 24 h)</div>
        </div>
        <div className="card">
          <h3>Capacity estimate</h3>
          <div className="big">{data.estimate.projectedDays === null ? '—' : `${data.estimate.projectedDays.toFixed(1)} days`}</div>
          <div className="hint">At current bitrates the drive can hold this many days of all cameras.</div>
          {needed > 0 && budget < needed ? (
            <Banner level="warning">Configured retention needs ~{formatBytes(needed)} but ~{formatBytes(Math.max(0, budget))} is available. 14-day retention is a target: the oldest footage will be {data.settings.lowSpacePolicy === 'delete-oldest' ? 'removed early' : 'kept, and recording will stop'} when the disk fills. Reduce retention, use sub-streams, or add storage.</Banner>
          ) : needed > 0 ? <Banner level="ok">Enough space for the configured retention.</Banner> : null}
        </div>
        <div className="card">
          <h3>Recording health</h3>
          <div className="facts compact">
            <div><span>Segments processed</span>{data.finalizer.finalized}</div>
            <div><span>Waiting</span>{data.finalizer.pending}</div>
            <div><span>Damaged (kept)</span>{data.finalizer.damaged}</div>
            <div><span>Last processed</span>{ago(data.finalizer.lastFinalizedAt || null)}</div>
            <div><span>Last cleanup</span>{h.lastCleanupAt ? formatDateTime(h.lastCleanupAt, me.preferences) : '—'} ({h.lastCleanup.expired} expired{h.lastCleanup.lowSpace ? `, ${h.lastCleanup.lowSpace} early for space` : ''})</div>
          </div>
          {data.finalizer.lastError && <div className="hint err">{data.finalizer.lastError}</div>}
        </div>
      </div>

      <h2>Per camera</h2>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Camera</th><th>Recording</th><th>Retention</th><th>Stored</th><th>Oldest</th><th>Rate</th><th>Needed for retention</th></tr></thead>
          <tbody>
            {data.cameras.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td>{c.recording ? <span className="badge rec"><span className="rec-dot" />REC</span> : <span className="hint">{c.recordingBlockedReason ?? 'No'}</span>}</td>
                <td>{c.retentionDays} d</td>
                <td>{formatBytes(c.bytes)} · {c.segments} files</td>
                <td>{c.oldest ? formatDateTime(c.oldest, me.preferences, false) : '—'}</td>
                <td>{c.bytesPerDay ? `${formatBytes(c.bytesPerDay)}/day` : '—'}</td>
                <td>{c.neededBytes ? formatBytes(c.neededBytes) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.orphanCameraIds.length > 0 && <p className="hint">Footage from {data.orphanCameraIds.length} deleted camera(s) is kept until it is 14 days old.</p>}

      {me.user.role === 'admin' && (
        <>
          <h2>Settings</h2>
          <div className="card form-card">
            <Field label="Storage folder" hint="To move existing footage: stop Fleet Tracker, move the whole folder, then select the new location here.">
              <input value={form.root} onChange={(e) => setForm({ ...form, root: e.target.value })} disabled={!canAdmin} />
            </Field>
            <div className="grid3">
              <Field label="Warn below (GB free)"><input type="number" min={1} value={form.warnFreeGB} onChange={(e) => setForm({ ...form, warnFreeGB: Number(e.target.value) })} disabled={!canAdmin} /></Field>
              <Field label="Minimum free (GB)"><input type="number" min={0.5} step={0.5} value={form.minFreeGB} onChange={(e) => setForm({ ...form, minFreeGB: Number(e.target.value) })} disabled={!canAdmin} /></Field>
              <Field label="When below minimum">
                <select value={form.lowSpacePolicy} onChange={(e) => setForm({ ...form, lowSpacePolicy: e.target.value as StorageInfo['settings']['lowSpacePolicy'] })} disabled={!canAdmin}>
                  <option value="delete-oldest">Delete oldest footage early (keep recording)</option>
                  <option value="stop-recording">Stop recording (keep footage)</option>
                </select>
              </Field>
            </div>
            {msg && <Banner level={msg.level}>{msg.text}</Banner>}
            <div className="row">
              <button className="btn primary" disabled={!canAdmin} onClick={async () => {
                try { await put('/api/storage/settings', form); setMsg({ level: 'ok', text: 'Storage settings saved.' }); reload(); } catch (e) { setMsg({ level: 'critical', text: errorMessage(e) }); }
              }}>Save</button>
              <button className="btn" disabled={!canAdmin} onClick={async () => { await post('/api/storage/cleanup'); setMsg({ level: 'ok', text: 'Retention check completed.' }); reload(); }}>Run retention check now</button>
              <button className="btn" disabled={!canAdmin} onClick={async () => { const r = await post<{ added: number; removedMissing: number }>('/api/storage/reindex'); setMsg({ level: 'ok', text: `Index rebuilt: ${r.added} files added, ${r.removedMissing} missing entries removed.` }); reload(); }}>Rebuild index from disk</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
