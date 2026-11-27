import { useEffect, useState } from 'react';
import { del, get, post, put, errorMessage } from '../lib/api';
import { useAuth, useMe } from '../lib/auth';
import type { Me, TimestampPosition } from '../lib/types';
import { formatDateTime, ago, timezoneOptions } from '../lib/time';
import { Banner, Field, Spinner, Toggle } from '../components/ui';

interface AdminSettings {
  general: { timezone: string; hour12: boolean; timestampPosition: TimestampPosition; showTimezoneName: boolean };
  network: { lanEnabled: boolean; lanBindAddress: string; extraHostnames: string[]; remoteAdmin: boolean };
  recording: { segmentSeconds: number; retentionDays: number };
  relay: { enabled: boolean; url: string; nvrId: string };
  timezones: string[]; tlsFingerprint: string | null; httpsPort: number; lanAddresses: string[];
}

export function SettingsPage() {
  const me = useMe();
  return (
    <div className="settings">
      <div className="toolbar"><h1>Settings</h1></div>
      <MyPreferences />
      <ChangePassword />
      <MySessions />
      {me.user.role === 'admin' && <SystemSettings />}
    </div>
  );
}

function MyPreferences() {
  const me = useMe();
  const { setMe } = useAuth();
  const [tzs, setTzs] = useState<string[]>([me.preferences.timezone]);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { setTzs(Intl.supportedValuesOf('timeZone')); }, []);
  const save = async (p: Record<string, unknown>) => {
    try { setMe(await put<Me>('/api/auth/me/preferences', p)); setMsg('Saved.'); } catch (e) { setMsg(errorMessage(e)); }
  };
  const p = me.preferences;
  return (
    <section className="card form-card">
      <h2>My display preferences</h2>
      <p className="hint">Footage is stored in UTC; these settings only change how times are shown to you. Preview: {formatDateTime(Date.now(), p)}</p>
      <div className="grid3">
        <Field label="Timezone"><select value={p.timezone} onChange={(e) => void save({ timezone: e.target.value })}>{timezoneOptions(p.timezone, tzs).map((z) => <option key={z}>{z}</option>)}</select></Field>
        <Field label="Clock"><select value={p.hour12 ? '12' : '24'} onChange={(e) => void save({ hour12: e.target.value === '12' })}><option value="24">24-hour</option><option value="12">12-hour (AM/PM)</option></select></Field>
        <Field label="Timestamp position on video"><select value={p.timestampPosition} onChange={(e) => void save({ timestampPosition: e.target.value })}><option value="top-left">Top left</option><option value="top-right">Top right</option><option value="bottom-left">Bottom left</option><option value="bottom-right">Bottom right</option></select></Field>
      </div>
      {msg && <div className="hint">{msg}</div>}
    </section>
  );
}

function ChangePassword() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<{ level: 'ok' | 'critical'; text: string } | null>(null);
  return (
    <section className="card form-card">
      <h2>Change my password</h2>
      <div className="grid2">
        <Field label="Current password"><input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" /></Field>
        <Field label="New password" hint="At least 10 characters. Other sessions will be signed out."><input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" /></Field>
      </div>
      {msg && <Banner level={msg.level}>{msg.text}</Banner>}
      <button className="btn" onClick={async () => { try { await post('/api/auth/me/password', { current, next }); setMsg({ level: 'ok', text: 'Password changed.' }); setCurrent(''); setNext(''); } catch (e) { setMsg({ level: 'critical', text: errorMessage(e) }); } }}>Change password</button>
    </section>
  );
}

function MySessions() {
  const [sessions, setSessions] = useState<{ id: string; current: boolean; lastSeenAt: number; ip: string; userAgent: string; via: string }[] | null>(null);
  const load = async () => setSessions(await get('/api/auth/sessions'));
  useEffect(() => { void load(); }, []);
  return (
    <section className="card form-card">
      <h2>My signed-in sessions</h2>
      {!sessions ? <Spinner /> : (
        <ul className="pick-list">
          {sessions.map((s) => (
            <li key={s.id}>
              <span>{s.current ? <strong>This session</strong> : s.userAgent.slice(0, 60)}</span>
              <span className="hint">{s.via} · {s.ip} · active {ago(s.lastSeenAt)}</span>
              {!s.current && <button className="btn small" onClick={async () => { await del(`/api/auth/sessions/${s.id}`); await load(); }}>Sign out</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SystemSettings() {
  const me = useMe();
  const [s, setS] = useState<AdminSettings | null>(null);
  const [msg, setMsg] = useState<{ level: 'ok' | 'critical' | 'warning'; text: string } | null>(null);
  const [hostnames, setHostnames] = useState('');
  const [relaySecret, setRelaySecret] = useState('');
  const canAdmin = me.access.canAdminister;
  const load = async () => { const d = await get<AdminSettings>('/api/settings'); setS(d); setHostnames(d.network.extraHostnames.join(', ')); };
  useEffect(() => { void load(); }, []);
  if (!s) return <Spinner />;
  const save = async (key: 'general' | 'network' | 'recording' | 'relay', value: unknown) => {
    try { await put(`/api/settings/${key}`, value); setMsg({ level: 'ok', text: 'Saved.' }); await load(); } catch (e) { setMsg({ level: 'critical', text: errorMessage(e) }); }
  };
  return (
    <>
      {!canAdmin && <Banner level="info">System settings can only be changed on the NVR computer (remote administration is disabled).</Banner>}
      {msg && <Banner level={msg.level}>{msg.text}</Banner>}
      <section className="card form-card">
        <h2>System defaults</h2>
        <p className="hint">Default display settings for new users and for export overlays and recording schedules.</p>
        <div className="grid3">
          <Field label="NVR timezone"><select disabled={!canAdmin} value={s.general.timezone} onChange={(e) => void save('general', { ...s.general, timezone: e.target.value })}>{timezoneOptions(s.general.timezone, s.timezones).map((z) => <option key={z}>{z}</option>)}</select></Field>
          <Field label="Clock"><select disabled={!canAdmin} value={s.general.hour12 ? '12' : '24'} onChange={(e) => void save('general', { ...s.general, hour12: e.target.value === '12' })}><option value="24">24-hour</option><option value="12">12-hour</option></select></Field>
          <Field label="Timestamp position"><select disabled={!canAdmin} value={s.general.timestampPosition} onChange={(e) => void save('general', { ...s.general, timestampPosition: e.target.value })}><option value="top-left">Top left</option><option value="top-right">Top right</option><option value="bottom-left">Bottom left</option><option value="bottom-right">Bottom right</option></select></Field>
        </div>
        <Toggle disabled={!canAdmin} checked={s.general.showTimezoneName} onChange={(v) => void save('general', { ...s.general, showTimezoneName: v })} label="Show timezone abbreviation next to times" />
      </section>

      <section className="card form-card">
        <h2>Network &amp; remote access</h2>
        <p className="hint">By default Fleet Tracker only listens on this computer. Nothing is exposed to the internet. For remote viewing use a VPN to your network, or the relay below.</p>
        <Toggle disabled={!canAdmin} checked={s.network.lanEnabled} onChange={(v) => void save('network', { ...s.network, lanEnabled: v })} label={`LAN access over HTTPS (port ${s.httpsPort}) — required for phone cameras and other devices`} />
        {s.network.lanEnabled && (
          <div className="facts compact">
            <div><span>Addresses</span>{s.lanAddresses.map((a) => `https://${a.includes(':') ? `[${a}]` : a}:${s.httpsPort}`).join('  ')}</div>
            <div><span>Certificate SHA-256</span><code className="wrap">{s.tlsFingerprint?.match(/.{1,4}/g)?.join(' ') ?? 'starting…'}</code></div>
            <div><span>Note</span>The certificate is self-signed: browsers will warn once. Compare the fingerprint above before trusting it, or install your own certificate (see docs).</div>
          </div>
        )}
        <Field label="Extra host names" hint="Names this NVR is reached by (VPN/MagicDNS name, relay host). Added to the HTTPS certificate on next regeneration and to the allowed Host list.">
          <input disabled={!canAdmin} value={hostnames} onChange={(e) => setHostnames(e.target.value)} onBlur={() => void save('network', { ...s.network, extraHostnames: hostnames.split(',').map((h) => h.trim()).filter(Boolean) })} />
        </Field>
        <Toggle disabled={!canAdmin} checked={s.network.remoteAdmin} onChange={(v) => void save('network', { ...s.network, remoteAdmin: v })} label="Allow administrative changes from other devices (not recommended)" />
      </section>

      <section className="card form-card">
        <h2>Remote relay (optional)</h2>
        <p className="hint">The NVR keeps an outbound, encrypted connection to a relay server you operate (see docs/REMOTE-ACCESS.md). Viewers sign in at the relay's HTTPS address with their normal Fleet Tracker account. No router port forwarding is needed. The relay terminates TLS, so run it on infrastructure you trust.</p>
        <div className="grid2">
          <Field label="Relay tunnel URL"><input disabled={!canAdmin} value={s.relay.url} placeholder="wss://relay.example.com/tunnel" onChange={(e) => setS({ ...s, relay: { ...s.relay, url: e.target.value } })} /></Field>
          <Field label="NVR ID"><input disabled={!canAdmin} value={s.relay.nvrId} onChange={(e) => setS({ ...s, relay: { ...s.relay, nvrId: e.target.value } })} /></Field>
        </div>
        <Field label="Relay secret" hint="Stored encrypted. Leave blank to keep the current secret."><input disabled={!canAdmin} type="password" value={relaySecret} onChange={(e) => setRelaySecret(e.target.value)} autoComplete="new-password" /></Field>
        <Toggle disabled={!canAdmin} checked={s.relay.enabled} onChange={(v) => setS({ ...s, relay: { ...s.relay, enabled: v } })} label="Connect to relay" />
        <button className="btn" disabled={!canAdmin} onClick={async () => {
          try {
            if (relaySecret) await put('/api/relay/secret', { secret: relaySecret });
            await save('relay', s.relay);
            setRelaySecret('');
          } catch (e) { setMsg({ level: 'critical', text: errorMessage(e) }); }
        }}>Save relay settings</button>
      </section>

      <section className="card form-card">
        <h2>Recording defaults</h2>
        <div className="grid2">
          <Field label="Default retention (days)"><input disabled={!canAdmin} type="number" min={1} max={14} value={s.recording.retentionDays} onChange={(e) => void save('recording', { ...s.recording, retentionDays: Number(e.target.value) })} /></Field>
          <Field label="Default segment length"><select disabled={!canAdmin} value={s.recording.segmentSeconds} onChange={(e) => void save('recording', { ...s.recording, segmentSeconds: Number(e.target.value) })}>{[60, 120, 300, 600, 900].map((x) => <option key={x} value={x}>{x / 60} min</option>)}</select></Field>
        </div>
      </section>
    </>
  );
}
