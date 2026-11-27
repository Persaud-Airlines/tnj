import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { get, post, setCsrf, setUnauthorizedHandler, ApiError } from './api';
import type { Me } from './types';

interface Status { product: string; version: string; setupRequired: boolean; signedIn: boolean; via: string }
interface AuthState {
  status: Status | null;
  me: Me | null;
  loading: boolean;
  error: string | null;
  refresh(): Promise<void>;
  setMe(me: Me | null): void;
  logout(): Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [me, setMeState] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const setMe = useCallback((m: Me | null) => {
    setMeState(m);
    setCsrf(m?.csrf ?? '');
  }, []);

  const refresh = useCallback(async () => {
    try {
      const s = await get<Status>('/api/status');
      setStatus(s);
      setError(null);
      if (s.signedIn) setMe(await get<Me>('/api/auth/me'));
      else setMe(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [setMe]);

  const logout = useCallback(async () => {
    try { await post('/api/auth/logout'); } catch { /* ignore */ }
    setMe(null);
    await refresh();
  }, [refresh, setMe]);

  useEffect(() => {
    setUnauthorizedHandler(() => { setMe(null); void refresh(); });
    void refresh();
  }, [refresh, setMe]);

  return <Ctx.Provider value={{ status, me, loading, error, refresh, setMe, logout }}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const c = useContext(Ctx);
  if (!c) throw new Error('AuthProvider missing');
  return c;
}

/** Non-null `me` for pages rendered behind the auth gate. */
export function useMe(): Me {
  const { me } = useAuth();
  if (!me) throw new Error('not signed in');
  return me;
}
