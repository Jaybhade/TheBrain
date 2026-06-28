'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AuthResult, LoginRequest, User } from '@thebrain/types';
import { api, setRefreshHandler } from './api';
import { msUntilRefresh } from './jwt';

interface AuthContextValue {
  token: string | null;
  user: User | null;
  /** True until the initial silent-refresh attempt settles (avoids login flash). */
  initializing: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  // SECURITY (#51): the access token + user live ONLY in memory — never in
  // localStorage/sessionStorage/cookies readable by JS. The refresh token is an
  // httpOnly cookie set by the API; it is never visible to this code. A page
  // refresh wipes this state, and the mount effect restores it via a silent
  // /auth/refresh (the cookie rides along).
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [initializing, setInitializing] = useState(true);

  // A ref mirrors the token so the scheduler/refresh closures always see the
  // latest value without re-subscribing.
  const tokenRef = useRef<string | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (refreshTimer.current) {
      clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
    }
  }, []);

  // Forward declaration via ref so applySession can reference scheduleRefresh
  // (which itself calls silentRefresh → applySession).
  const scheduleRefreshRef = useRef<(t: string) => void>(() => {});

  const applySession = useCallback((result: AuthResult) => {
    tokenRef.current = result.tokens.accessToken;
    setToken(result.tokens.accessToken);
    setUser(result.user);
    scheduleRefreshRef.current(result.tokens.accessToken);
  }, []);

  const clearSession = useCallback(() => {
    clearTimer();
    tokenRef.current = null;
    setToken(null);
    setUser(null);
  }, [clearTimer]);

  /** One silent refresh; returns the fresh access token or null on failure. */
  const silentRefresh = useCallback(async (): Promise<string | null> => {
    try {
      const result = await api.refresh();
      applySession(result);
      return result.tokens.accessToken;
    } catch {
      clearSession();
      return null;
    }
  }, [applySession, clearSession]);

  // Schedule the next silent refresh at exp - 60s (clamped to >= 0).
  const scheduleRefresh = useCallback(
    (accessToken: string) => {
      clearTimer();
      const delay = msUntilRefresh(accessToken);
      refreshTimer.current = setTimeout(() => {
        void silentRefresh();
      }, delay);
    },
    [clearTimer, silentRefresh],
  );

  useEffect(() => {
    scheduleRefreshRef.current = scheduleRefresh;
  }, [scheduleRefresh]);

  // Register the 401-retry refresh hook with the api client so any request that
  // 401s triggers a single silent refresh + retry.
  useEffect(() => {
    setRefreshHandler(silentRefresh);
    return () => setRefreshHandler(null);
  }, [silentRefresh]);

  // On mount, attempt to restore the session from the httpOnly refresh cookie.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.refresh();
        if (!cancelled) applySession(result);
      } catch {
        // No valid cookie → stay logged out.
      } finally {
        if (!cancelled) setInitializing(false);
      }
    })();
    return () => {
      cancelled = true;
      clearTimer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const login = useCallback(
    async (email: string, password: string) => {
      const result = (await api.login({ email, password } satisfies LoginRequest)) as AuthResult;
      applySession(result);
    },
    [applySession],
  );

  const logout = useCallback(() => {
    clearSession();
    // Best-effort: tell the API to revoke + clear the httpOnly cookie.
    void api.logout().catch(() => {});
  }, [clearSession]);

  return (
    <AuthContext.Provider value={{ token, user, initializing, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
