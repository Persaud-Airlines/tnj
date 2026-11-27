import { useState } from 'react';
import { get } from '../lib/api';
import { useMe } from '../lib/auth';
import { useAsync } from '../lib/useAsync';
import type { Alert } from '../lib/types';
import { formatBytes, formatDateTime, formatDuration } from '../lib/time';
import { Banner, Spinner, StateBadge } from '../components/ui';

/* eslint-disable @typescript-eslint/no-explicit-any -- diagnostics payload is displayed, not processed */
export function DiagnosticsPage() {
  const me = useMe();
  const { data: d, error, reload } = useAsync(() => get<any>('/api/diagnostics'), []);
  const [tab, setTab] = useState<'overview' | 'alerts' | 'audit'>('overview');
  const alerts = useAsync(() => get<Alert[]>('/api/alerts?all=true'), [tab]);
  const audit = useAsync(() => get<any[]>('/api/audit?limit=200'), [tab]);
  if (error) return <Banner level="critical">{error}</Banner>;
  if (!d) return <Spinner />;
  const copy = () => void navigator.clipboard?.writeText(JSON.stringify(d, null, 2));
  return (
    <div className="diagnostics">
      <div className="toolbar">
        <h1>Diagnostics</h1>
        <div className="seg">{(['overview', 'alerts', 'audit'] as const).map((t) => <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>)}</div>
        <div className="spacer" />
        <button className="btn" onClick={reload}>Refresh</button>
        <button className="btn" onClick={copy} title="Copy a support report (contains no passwords or keys)">Copy report</button>
      </div>
      {tab === 'overview' && (
        <div className="cards">
          <div className="card"><h3>Service</h3><div className="facts compact">
            <div><span>Version</span>{d.product} {d.version}</div>
            <div><span>Uptime</span>{formatDuration(d.runtime.uptimeSec * 1000)}</div>
            <div><span>Platform</span>{d.runtime.platform} ({d.runtime.arch}), Node {d.runtime.node}</div>
            <div><span>Memory</span>{d.runtime.memoryMB} MB · {d.runtime.cpus} CPUs</div>
            <div><span>Data folder</span><code className="wrap">{d.dataDir}</code></div>
            <div><span>Server time</span>{d.clock.serverTimeUtc} UTC · NVR zone {d.clock.timezone}</div>
          </div></div>
          <div className="card"><h3>Video engine (ffmpeg)</h3>
            {!d.ffmpeg.available ? <Banner level="critical">ffmpeg not available: {d.ffmpeg.error}</Banner> : (
              <div className="facts compact">
                <div><span>Version</span>{d.ffmpeg.version}</div>
                <div><span>H.264 encoders</span>{d.ffmpeg.h264Encoders.join(', ') || 'none (USB cameras/transcoding unavailable)'}</div>
                <div><span>Overlay (drawtext)</span>{d.ffmpeg.hasDrawtext ? 'available' : 'missing'}</div>
                <div><span>Capture devices</span>{d.ffmpeg.devices.join(', ') || '—'}</div>
              </div>
            )}
          </div>
          <div className="card"><h3>Security</h3><div className="facts compact">
            <div><span>Secret protection</span>{d.security.keyProtection === 'dpapi' ? 'Windows DPAPI' : d.security.keyProtection === 'libsecret' ? 'OS keyring (libsecret)' : d.security.keyProtection === 'env' ? 'Environment-supplied key' : 'File permissions only (weaker)'}</div>
            <div><span>Remote admin</span>{d.security.remoteAdmin ? 'Enabled' : 'Disabled'}</div>
            <div><span>LAN HTTPS</span>{d.network.lanEnabled ? d.network.lanUrls.join(' ') : 'Off (local only)'}</div>
            {d.security.tlsFingerprint && <div><span>TLS SHA-256</span><code className="wrap">{d.security.tlsFingerprint}</code></div>}
          </div></div>
          <div className="card"><h3>Storage</h3><div className="facts compact">
            <div><span>Folder</span><code className="wrap">{d.storage.root}</code></div>
            <div><span>Free</span>{d.storage.disk ? `${formatBytes(d.storage.disk.freeBytes)} of ${formatBytes(d.storage.disk.totalBytes)}` : 'unavailable'}</div>
            <div><span>State</span>{d.storage.health.state}{d.storage.health.unavailableReason ? ` — ${d.storage.health.unavailableReason}` : ''}</div>
            <div><span>Segments pending</span>{d.storage.finalizer.pending} · damaged {d.storage.finalizer.damaged}</div>
          </div></div>
          <div className="card wide"><h3>Cameras</h3>
            <table className="table"><thead><tr><th>Camera</th><th>State</th><th>Video</th><th>Restarts</th><th>Error</th></tr></thead><tbody>
              {d.cameras.map((c: any) => (
                <tr key={c.id}><td>{c.name} <span className="hint">{c.kind}</span></td><td><StateBadge state={c.status?.state} /></td>
                  <td>{c.status?.codec ? `${c.status.codec} ${c.status.width}×${c.status.height} ${c.status.bitrateKbps ?? '?'} kbit/s` : '—'}</td>
                  <td>{c.status?.restarts ?? 0}</td><td>{c.status?.error ? <><strong>{c.status.error.code}</strong>: {c.status.error.message}</> : '—'}</td></tr>
              ))}
            </tbody></table>
          </div>
        </div>
      )}
      {tab === 'alerts' && (alerts.data ? (
        <table className="table"><thead><tr><th>When</th><th>Level</th><th>Message</th><th>Status</th></tr></thead><tbody>
          {alerts.data.map((a) => <tr key={a.id}><td>{formatDateTime(a.updatedAt, me.preferences)}</td><td><span className={`badge lvl-${a.level}`}>{a.level}</span></td><td>{a.message}{a.occurrences > 1 ? ` (×${a.occurrences})` : ''}</td><td>{a.resolvedAt ? 'resolved' : a.acknowledgedAt ? 'acknowledged' : 'open'}</td></tr>)}
        </tbody></table>
      ) : <Spinner />)}
      {tab === 'audit' && (audit.data ? (
        <table className="table"><thead><tr><th>When</th><th>User</th><th>Action</th><th>Target</th><th>From</th></tr></thead><tbody>
          {audit.data.map((a) => <tr key={a.id}><td>{formatDateTime(a.ts, me.preferences)}</td><td>{a.username || '—'}</td><td>{a.action}</td><td>{a.target}</td><td>{a.ip}</td></tr>)}
        </tbody></table>
      ) : <Spinner />)}
    </div>
  );
}
