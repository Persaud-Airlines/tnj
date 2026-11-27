import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './lib/auth';
import { LiveProvider } from './lib/live';
import { Shell } from './components/Shell';
import { Banner, Spinner } from './components/ui';
import { LoginPage } from './pages/Login';
import { SetupPage } from './pages/Setup';
import { LivePage, SingleCameraPage } from './pages/Live';
import { RecordingsPage } from './pages/Recordings';
import { CamerasPage } from './pages/Cameras';
import { StoragePage } from './pages/Storage';
import { UsersPage } from './pages/Users';
import { SettingsPage } from './pages/Settings';
import { DiagnosticsPage } from './pages/Diagnostics';

export function App() {
  const { loading, status, me, error } = useAuth();
  if (loading) return <div className="center"><Spinner label="Connecting to Fleet Tracker…" /></div>;
  if (!status) return <div className="center"><Banner level="critical">{error ?? 'The Fleet Tracker service is not reachable.'}</Banner></div>;
  if (status.setupRequired) {
    return <Routes><Route path="/setup" element={<SetupPage />} /><Route path="*" element={<Navigate to="/setup" replace />} /></Routes>;
  }
  if (!me) {
    return <Routes><Route path="/login" element={<LoginPage />} /><Route path="*" element={<Navigate to="/login" replace />} /></Routes>;
  }
  const isAdmin = me.user.role === 'admin';
  return (
    <LiveProvider>
      <Routes>
        <Route element={<Shell />}>
          <Route path="/live" element={<LivePage />} />
          <Route path="/live/:id" element={<SingleCameraPage />} />
          <Route path="/recordings" element={<RecordingsPage />} />
          {isAdmin && <Route path="/cameras" element={<CamerasPage />} />}
          {me.user.role !== 'viewer' && <Route path="/storage" element={<StoragePage />} />}
          {isAdmin && <Route path="/users" element={<UsersPage />} />}
          <Route path="/settings" element={<SettingsPage />} />
          {isAdmin && <Route path="/diagnostics" element={<DiagnosticsPage />} />}
          <Route path="*" element={<Navigate to="/live" replace />} />
        </Route>
      </Routes>
    </LiveProvider>
  );
}
