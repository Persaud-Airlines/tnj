import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { post, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import type { Me } from '../lib/types';
import { Banner, Field } from '../components/ui';
import { Logo, PRODUCT } from '../components/Shell';

export function LoginPage() {
  const { me, setMe, status } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (status?.setupRequired) return <Navigate to="/setup" replace />;
  if (me) return <Navigate to="/live" replace />;
  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true); setError(null);
        try { setMe(await post<Me>('/api/auth/login', { username, password })); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
      }}>
        <div className="auth-brand"><Logo size={40} /><h1>{PRODUCT}</h1></div>
        <p className="muted">Sign in to view cameras.</p>
        <Field label="Username"><input autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required /></Field>
        <Field label="Password"><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
        {error && <Banner level="critical">{error}</Banner>}
        <button className="btn primary block" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <p className="hint">Connection: {window.location.protocol === 'https:' ? 'encrypted (HTTPS)' : window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost' ? 'local to this computer' : 'NOT encrypted — use the https:// address'}</p>
      </form>
    </div>
  );
}
