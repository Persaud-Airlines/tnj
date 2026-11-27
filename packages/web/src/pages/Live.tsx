import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { put, post } from '../lib/api';
import { useAuth, useMe } from '../lib/auth';
import { useLive } from '../lib/live';
import type { Me } from '../lib/types';
import { CameraTile } from '../components/CameraTile';
import { Empty, RecBadge, StateBadge } from '../components/ui';
import { ago, formatBytes } from '../lib/time';

const LAYOUTS = ['1', '4', '9', '16'] as const;

export function LivePage() {
  const me = useMe();
  const { setMe } = useAuth();
  const { cameras, statuses } = useLive();
  const nav = useNavigate();
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const layout = me.preferences.layout;
  const per = Number(layout);
  const cols = Math.sqrt(per);
  const list = useMemo(() => cameras.filter((c) => !filter || c.name.toLowerCase().includes(filter.toLowerCase()) || c.labels.some((l) => l.toLowerCase().includes(filter.toLowerCase()))), [cameras, filter]);
  const pages = Math.max(1, Math.ceil(list.length / per));
  const p = Math.min(page, pages - 1);
  const shown = list.slice(p * per, p * per + per);

  const setLayout = async (l: (typeof LAYOUTS)[number]) => {
    try { setMe(await put<Me>('/api/auth/me/preferences', { layout: l })); } catch { /* ignore */ }
  };

  if (!cameras.length) {
    return (
      <Empty title="No cameras yet">
        {me.user.role === 'admin' ? <p>Add up to 16 cameras on the <Link to="/cameras">Cameras</Link> page.</p> : <p>No cameras have been shared with your account. Ask an administrator for access.</p>}
      </Empty>
    );
  }

  return (
    <div className="live">
      <div className="toolbar">
        <h1>Live</h1>
        <div className="seg" role="group" aria-label="Grid layout">
          {LAYOUTS.map((l) => <button key={l} className={l === layout ? 'active' : ''} onClick={() => void setLayout(l)} aria-pressed={l === layout}>{l === '1' ? '1' : `${Math.sqrt(+l)}×${Math.sqrt(+l)}`}</button>)}
        </div>
        <input className="search" placeholder="Filter by name or label" value={filter} onChange={(e) => { setFilter(e.target.value); setPage(0); }} aria-label="Filter cameras" />
        {pages > 1 && (
          <div className="pager">
            <button className="btn small" disabled={p === 0} onClick={() => setPage(p - 1)}>‹</button>
            <span>{p + 1} / {pages}</span>
            <button className="btn small" disabled={p >= pages - 1} onClick={() => setPage(p + 1)}>›</button>
          </div>
        )}
      </div>
      <div className="grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {shown.map((c) => (
          <CameraTile key={c.id} camera={c} status={statuses[c.id]} prefs={me.preferences} onOpen={() => nav(`/live/${c.id}`)} />
        ))}
      </div>
    </div>
  );
}

export function SingleCameraPage() {
  const me = useMe();
  const { id } = useParams();
  const { cameras, statuses } = useLive();
  const nav = useNavigate();
  const cam = cameras.find((c) => c.id === Number(id));
  const st = cam ? statuses[cam.id] : undefined;
  const idx = cam ? cameras.indexOf(cam) : -1;
  if (!cam) return <Empty title="Camera not found"><Link to="/live">Back to Live</Link></Empty>;
  const isAdmin = me.user.role === 'admin';
  return (
    <div className="single">
      <div className="toolbar">
        <button className="btn" onClick={() => nav('/live')}>← Grid</button>
        <h1>{cam.name}</h1>
        <StateBadge state={cam.enabled ? st?.state : 'disabled'} />
        <RecBadge status={cam.enabled ? st : null} />
        <div className="spacer" />
        <button className="btn" disabled={idx <= 0} onClick={() => nav(`/live/${cameras[idx - 1]!.id}`)}>‹ Prev</button>
        <button className="btn" disabled={idx >= cameras.length - 1} onClick={() => nav(`/live/${cameras[idx + 1]!.id}`)}>Next ›</button>
        <Link className="btn" to={`/recordings?camera=${cam.id}`}>Recordings</Link>
        {me.user.role !== 'viewer' && <button className="btn" onClick={() => void post(`/api/cameras/${cam.id}/restart`)}>Reconnect</button>}
        {isAdmin && <Link className="btn" to={`/cameras?edit=${cam.id}`}>Settings</Link>}
      </div>
      <CameraTile camera={cam} status={st} prefs={me.preferences} large />
      <div className="facts">
        {cam.description && <div><span>Location</span>{cam.description}</div>}
        {cam.labels.length > 0 && <div><span>Labels</span>{cam.labels.join(', ')}</div>}
        <div><span>Last frame</span>{ago(st?.lastFrameAt ?? null)}</div>
        <div><span>Video</span>{st?.codec ? `${st.codec.toUpperCase()} ${st.width}×${st.height}${st.fps ? ` @ ${st.fps} fps` : ''}` : '—'}</div>
        <div><span>Bitrate</span>{st?.bitrateKbps ? `${st.bitrateKbps} kbit/s (~${formatBytes(st.bitrateKbps * 1000 / 8 * 86400)}/day)` : '—'}</div>
        <div><span>Recording</span>{st?.recording ? 'Active' : st?.recordingBlockedReason ?? 'Inactive'}</div>
        <div><span>Retention</span>{cam.retentionDays} days</div>
        {st?.error && <div><span>Last error</span>{st.error.message}</div>}
      </div>
    </div>
  );
}
