import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useState } from 'react';
import { useAuth, useMe } from '../lib/auth';
import { useLive } from '../lib/live';
import { post } from '../lib/api';
import { Banner } from './ui';

export const PRODUCT = 'DE-TECH-TIVE Fleet Tracker';

export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <rect width="64" height="64" rx="14" fill="#122033" />
      <circle cx="30" cy="30" r="14" fill="none" stroke="#4fb3ff" strokeWidth="5" />
      <path d="M40 40l12 12" stroke="#4fb3ff" strokeWidth="6" strokeLinecap="round" />
      <circle cx="30" cy="30" r="5" fill="#ff5a5a" />
    </svg>
  );
}

export function Shell() {
  const me = useMe();
  const { logout } = useAuth();
  const { cameras, statuses, alerts, connected } = useLive();
  const nav = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const isAdmin = me.user.role === 'admin';
  const canExport = me.user.role !== 'viewer';
  const recording = cameras.filter((c) => statuses[c.id]?.recording).length;
  const online = cameras.filter((c) => statuses[c.id]?.state === 'online').length;
  const enabled = cameras.filter((c) => c.enabled).length;
  const critical = alerts.filter((a) => a.level === 'critical');
  const warnings = alerts.filter((a) => a.level === 'warning');

  const links: [string, string, boolean][] = [
    ['/live', 'Live', true],
    ['/recordings', 'Recordings', true],
    ['/cameras', 'Cameras', isAdmin],
    ['/storage', 'Storage', canExport],
    ['/users', 'Users & Access', isAdmin],
    ['/settings', 'Settings', true],
    ['/diagnostics', 'Diagnostics', isAdmin],
  ];

  return (
    <div className={`shell ${menuOpen ? 'menu-open' : ''}`}>
      <header className="topbar">
        <button className="btn ghost icon only-mobile" aria-label="Menu" onClick={() => setMenuOpen((v) => !v)}>☰</button>
        <div className="brand"><Logo /><span>{PRODUCT}</span></div>
        <div className="topbar-status" aria-live="polite">
          <span className={`pill ${recording ? 'pill-rec' : 'pill-muted'}`} title="Cameras currently writing footage to disk">
            {recording ? <span className="rec-dot" aria-hidden /> : null}{recording}/{enabled} recording
          </span>
          <span className="pill pill-muted" title="Cameras delivering video">{online}/{enabled} live</span>
          {!connected && <span className="pill pill-warn" title="Live status updates are reconnecting">Status reconnecting…</span>}
          {me.access.via !== 'loopback' && <span className="pill pill-muted" title="You are connected remotely">Remote ({me.access.via === 'relay' ? 'relay' : 'LAN/VPN'})</span>}
        </div>
        <div className="topbar-user">
          <span className="who">{me.user.displayName || me.user.username} · {me.user.role}</span>
          <button className="btn ghost" onClick={async () => { await logout(); nav('/login'); }}>Sign out</button>
        </div>
      </header>
      <nav className="sidebar" aria-label="Main" onClick={() => setMenuOpen(false)}>
        {links.filter(([, , show]) => show).map(([to, label]) => (
          <NavLink key={to} to={to} className={({ isActive }) => (isActive ? 'active' : '')}>{label}</NavLink>
        ))}
        <div className="sidebar-foot">
          <div>Privacy: cameras record video only (no audio).</div>
        </div>
      </nav>
      <main className="content">
        {(critical.length > 0 || warnings.length > 0) && (
          <div className="alerts">
            {[...critical, ...warnings].slice(0, 3).map((a) => (
              <Banner key={a.id} level={a.level} action={me.user.role !== 'viewer' && !a.acknowledgedAt ? (
                <button className="btn small" onClick={() => void post(`/api/alerts/${a.id}/ack`)}>Acknowledge</button>
              ) : undefined}>
                {a.message}{a.occurrences > 1 ? ` (×${a.occurrences})` : ''}
              </Banner>
            ))}
            {critical.length + warnings.length > 3 && <div className="hint">+{critical.length + warnings.length - 3} more — see Diagnostics.</div>}
          </div>
        )}
        <Outlet />
      </main>
    </div>
  );
}
