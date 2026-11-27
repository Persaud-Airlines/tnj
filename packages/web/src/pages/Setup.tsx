import { useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { get, post, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Banner, Field, Toggle } from '../components/ui';
import { Logo, PRODUCT } from '../components/Shell';
import { timezoneOptions } from '../lib/time';

export function SetupPage() {
  const { status, refresh } = useAuth();
  const [defaults, setDefaults] = useState<{ timezone: string; storageRoot: string; timezones: string[] } | null>(null);
  const params = new URLSearchParams(window.location.search);
  const [token, setToken] = useState(params.get('token') ?? '');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [timezone, setTimezone] = useState('');
  const [storageRoot, setStorageRoot] = useState('');
  const [lanEnabled, setLanEnabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    get<{ timezone: string; storageRoot: string; timezones: string[] }>('/api/setup/defaults').then((d) => {
      setDefaults(d);
      setTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || d.timezone);
      setStorageRoot(d.storageRoot);
    }).catch((e) => setError(errorMessage(e)));
    if (params.get('token')) window.history.replaceState(null, '', '/setup');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (status && !status.setupRequired) return <Navigate to="/login" replace />;
  const mismatch = password2.length > 0 && password !== password2;
  return (
    <div className="auth-page">
      <form className="auth-card wide" onSubmit={async (e) => {
        e.preventDefault();
        if (password !== password2) { setError('Passwords do not match.'); return; }
        setBusy(true); setError(null);
        try {
          await post('/api/setup', { token, username, displayName, password, timezone, storageRoot, lanEnabled });
          await refresh();
        } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
      }}>
        <div className="auth-brand"><Logo size={40} /><h1>{PRODUCT}</h1></div>
        <h2>First-run setup</h2>
        <p className="muted">Create the administrator account and choose where footage is stored. There are no default accounts or passwords.</p>
        <Field label="Setup code" hint="Shown by the desktop app on first start (also in setup-token.txt in the data folder).">
          <input value={token} onChange={(e) => setToken(e.target.value)} required autoComplete="off" />
        </Field>
        <div className="grid2">
          <Field label="Administrator username"><input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" pattern={'[A-Za-z0-9._@\\-]{3,64}'} /></Field>
          <Field label="Display name (optional)"><input value={displayName} onChange={(e) => setDisplayName(e.target.value)} /></Field>
          <Field label="Password" hint="At least 10 characters; a passphrase works well."><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={10} autoComplete="new-password" /></Field>
          <Field label="Confirm password" error={mismatch ? 'Passwords do not match' : null}><input type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} required autoComplete="new-password" /></Field>
        </div>
        <Field label="Timezone" hint="Recordings are stored in UTC and displayed in this zone (users can choose their own).">
          <select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
            {timezoneOptions(timezone, defaults?.timezones).map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </Field>
        <Field label="Recording storage folder" hint="Use a dedicated drive if possible. Up to 14 days per camera is kept when space allows.">
          <input value={storageRoot} onChange={(e) => setStorageRoot(e.target.value)} required />
        </Field>
        <Toggle checked={lanEnabled} onChange={setLanEnabled} label="Enable LAN access (HTTPS) — needed for Android phone cameras and viewing from other devices on your network" />
        {error && <Banner level="critical">{error}</Banner>}
        <button className="btn primary block" disabled={busy || mismatch}>{busy ? 'Setting up…' : 'Complete setup'}</button>
      </form>
    </div>
  );
}
