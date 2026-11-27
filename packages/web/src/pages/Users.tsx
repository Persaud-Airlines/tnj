import { useState } from 'react';
import { del, get, post, put, errorMessage } from '../lib/api';
import { useMe } from '../lib/auth';
import { useLive } from '../lib/live';
import { useAsync } from '../lib/useAsync';
import type { Role, User } from '../lib/types';
import { ago } from '../lib/time';
import { Banner, ConfirmDialog, Field, Modal, Spinner, Toggle } from '../components/ui';

const ROLE_HELP: Record<Role, string> = {
  admin: 'Full control: cameras, users, storage, settings. Sees all cameras.',
  operator: 'Views assigned cameras, plays back and exports footage, acknowledges alerts.',
  viewer: 'Views live and recorded video of assigned cameras only.',
};

export function UsersPage() {
  const me = useMe();
  const { data: users, error, reload } = useAsync(() => get<User[]>('/api/users'), []);
  const [editing, setEditing] = useState<User | 'new' | null>(null);
  const [deleting, setDeleting] = useState<User | null>(null);
  const [resetting, setResetting] = useState<User | null>(null);
  const canAdmin = me.access.canAdminister;
  if (error) return <Banner level="critical">{error}</Banner>;
  if (!users) return <Spinner />;
  return (
    <div>
      <div className="toolbar"><h1>Users &amp; Access</h1><div className="spacer" /><button className="btn primary" disabled={!canAdmin} onClick={() => setEditing('new')}>+ Add user</button></div>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>User</th><th>Role</th><th>Cameras</th><th>Last sign-in</th><th>Status</th><th aria-label="Actions" /></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className={u.disabled ? 'dim' : ''}>
                <td><strong>{u.username}</strong>{u.displayName && <div className="hint">{u.displayName}</div>}</td>
                <td>{u.role}</td>
                <td>{u.role === 'admin' || u.allCameras ? 'All' : `${u.cameraIds.length} assigned`}</td>
                <td>{ago(u.lastLoginAt)}</td>
                <td>{u.disabled ? 'Disabled' : 'Active'}</td>
                <td className="actions">
                  <button className="btn small" disabled={!canAdmin} onClick={() => setEditing(u)}>Edit</button>
                  <button className="btn small" disabled={!canAdmin} onClick={() => setResetting(u)}>Reset password</button>
                  <button className="btn small danger" disabled={!canAdmin || u.id === me.user.id} onClick={() => setDeleting(u)}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h2>Roles</h2>
      <ul className="plain">{(Object.keys(ROLE_HELP) as Role[]).map((r) => <li key={r}><strong>{r}</strong> — {ROLE_HELP[r]}</li>)}</ul>
      {editing && <UserEditor user={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
      {resetting && <ResetPassword user={resetting} onClose={() => setResetting(null)} />}
      {deleting && <ConfirmDialog title={`Delete user ${deleting.username}`} message="The account and its sessions are removed immediately." confirmLabel="Delete user" requireText={deleting.username} onClose={() => setDeleting(null)} onConfirm={async () => { await del(`/api/users/${deleting.id}`); reload(); }} />}
    </div>
  );
}

function UserEditor({ user, onClose, onSaved }: { user: User | null; onClose: () => void; onSaved: () => void }) {
  const { cameras } = useLive();
  const [username, setUsername] = useState(user?.username ?? '');
  const [displayName, setDisplayName] = useState(user?.displayName ?? '');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>(user?.role ?? 'viewer');
  const [allCameras, setAllCameras] = useState(user?.allCameras ?? false);
  const [cameraIds, setCameraIds] = useState<number[]>(user?.cameraIds ?? []);
  const [disabled, setDisabled] = useState(user?.disabled ?? false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={user ? `Edit ${user.username}` : 'Add user'} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={async () => {
        setError(null);
        try {
          if (user) await put(`/api/users/${user.id}`, { displayName, role, allCameras, cameraIds, disabled });
          else await post('/api/users', { username, displayName, password, role, allCameras, cameraIds });
          onSaved();
        } catch (e) { setError(errorMessage(e)); }
      }}>Save</button>
    </>}>
      <div className="stack">
        {!user && <Field label="Username"><input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" /></Field>}
        <Field label="Display name"><input value={displayName} onChange={(e) => setDisplayName(e.target.value)} /></Field>
        {!user && <Field label="Initial password" hint="At least 10 characters. Share it securely; the user can change it under Settings."><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></Field>}
        <Field label="Role" hint={ROLE_HELP[role]}>
          <select value={role} onChange={(e) => setRole(e.target.value as Role)}><option value="viewer">Viewer</option><option value="operator">Operator</option><option value="admin">Administrator</option></select>
        </Field>
        {role !== 'admin' && <>
          <Toggle checked={allCameras} onChange={setAllCameras} label="Access to all cameras (including cameras added later)" />
          {!allCameras && (
            <fieldset className="checks"><legend>Cameras</legend>
              {cameras.map((c) => (
                <label key={c.id}><input type="checkbox" checked={cameraIds.includes(c.id)} onChange={(e) => setCameraIds(e.target.checked ? [...cameraIds, c.id] : cameraIds.filter((x) => x !== c.id))} /> {c.name}</label>
              ))}
            </fieldset>
          )}
        </>}
        {user && <Toggle checked={disabled} onChange={setDisabled} label="Account disabled (signs the user out)" />}
        {error && <Banner level="critical">{error}</Banner>}
      </div>
    </Modal>
  );
}

function ResetPassword({ user, onClose }: { user: User; onClose: () => void }) {
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  return (
    <Modal title={`Reset password — ${user.username}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button>{!done && <button className="btn primary" onClick={async () => { try { await post(`/api/users/${user.id}/password`, { password: pw }); setDone(true); } catch (e) { setError(errorMessage(e)); } }}>Set password</button>}</>}>
      {done ? <Banner level="ok">Password changed. The user's sessions were signed out.</Banner> : <Field label="New password"><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" /></Field>}
      {error && <Banner level="critical">{error}</Banner>}
    </Modal>
  );
}
