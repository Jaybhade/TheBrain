import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import * as SecureStore from 'expo-secure-store';
import type { AuthTokens, LoginRequest } from '@thebrain/types';
import { api, setSessionRefresher, setTokenProvider } from '../lib/api';
import { registerForPushNotifications } from '../lib/push';

const ACCESS_KEY = 'thebrain.accessToken';
const REFRESH_KEY = 'thebrain.refreshToken';

interface AuthState {
  /** Null while we restore tokens from secure storage on launch. */
  ready: boolean;
  isAuthenticated: boolean;
  signIn: (input: LoginRequest) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);

  // The token lives in a ref so the api provider always reads the latest value
  // synchronously, without re-subscribing on every render.
  const accessTokenRef = useRef<string | null>(null);

  // Wire the api client to read our access token (runs once, before any call).
  useEffect(() => {
    setTokenProvider(() => accessTokenRef.current);
  }, []);

  // De-duplicates concurrent refreshes. Refresh tokens are SINGLE-USE and
  // rotated server-side, so two parallel 401s each refreshing would spend the
  // same token twice — the second call replays a spent token, gets rejected,
  // and signs the user out mid-capture. Every caller awaits the same promise.
  const refreshInFlight = useRef<Promise<boolean> | null>(null);

  const persist = useCallback(async (tokens: AuthTokens, registerPush = true) => {
    accessTokenRef.current = tokens.accessToken;
    await Promise.all([
      SecureStore.setItemAsync(ACCESS_KEY, tokens.accessToken),
      // The rotated refresh token MUST replace the stored one — keeping the old
      // one would make the NEXT refresh replay a spent token and fail.
      SecureStore.setItemAsync(REFRESH_KEY, tokens.refreshToken),
    ]);
    setIsAuthenticated(true);
    // Register this device for reminder pushes (#9). Best-effort — never blocks
    // login, and is a no-op without a real device / notification permission.
    // Skipped on a silent refresh: re-registering on every token rotation is
    // pointless traffic, and it already ran at sign-in.
    if (registerPush) void registerForPushNotifications();
  }, []);

  // Restore silently on launch so logged-in users skip straight to capture.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const access = await SecureStore.getItemAsync(ACCESS_KEY);
        if (!cancelled && access) {
          accessTokenRef.current = access;
          setIsAuthenticated(true);
          // Refresh the registered push token for already-logged-in users (#9).
          void registerForPushNotifications();
        }
      } catch {
        // Storage failure → treat as logged out; the login screen still works.
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const signIn = useCallback(
    async (input: LoginRequest) => {
      const result = await api.login(input);
      await persist(result.tokens);
    },
    [persist],
  );

  const signOut = useCallback(async () => {
    accessTokenRef.current = null;
    setIsAuthenticated(false);
    await Promise.all([
      SecureStore.deleteItemAsync(ACCESS_KEY),
      SecureStore.deleteItemAsync(REFRESH_KEY),
    ]);
  }, []);

  /**
   * Exchange the stored refresh token for a fresh pair. Returns true when a new
   * access token is live (the caller may retry), false when the session is over.
   *
   * Only a genuine auth rejection signs the user out. A NETWORK failure must
   * not: being briefly offline is not a reason to destroy a valid session and
   * lose the tokens needed to recover when connectivity returns.
   */
  const refreshSession = useCallback(async (): Promise<boolean> => {
    if (refreshInFlight.current) return refreshInFlight.current;

    const run = (async (): Promise<boolean> => {
      try {
        const stored = await SecureStore.getItemAsync(REFRESH_KEY);
        if (!stored) {
          await signOut();
          return false;
        }
        const result = await api.refresh(stored);
        await persist(result.tokens, false);
        return true;
      } catch (err) {
        // 401/403 → the refresh token is spent, revoked or expired: really over.
        // Anything else (offline, DNS, 5xx) → keep the session and let the
        // caller surface a retryable error.
        const status = (err as { status?: number }).status;
        if (status === 401 || status === 403) await signOut();
        return false;
      } finally {
        refreshInFlight.current = null;
      }
    })();

    refreshInFlight.current = run;
    return run;
  }, [persist, signOut]);

  // Wire the api client's 401 hook to this context's refresh routine.
  useEffect(() => {
    setSessionRefresher(refreshSession);
    return () => setSessionRefresher(null);
  }, [refreshSession]);

  const value = useMemo<AuthState>(
    () => ({ ready, isAuthenticated, signIn, signOut }),
    [ready, isAuthenticated, signIn, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
