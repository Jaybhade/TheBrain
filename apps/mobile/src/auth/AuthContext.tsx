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
import { api, setTokenProvider } from '../lib/api';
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

  const persist = useCallback(async (tokens: AuthTokens) => {
    accessTokenRef.current = tokens.accessToken;
    await Promise.all([
      SecureStore.setItemAsync(ACCESS_KEY, tokens.accessToken),
      SecureStore.setItemAsync(REFRESH_KEY, tokens.refreshToken),
    ]);
    setIsAuthenticated(true);
    // Register this device for reminder pushes (#9). Best-effort — never blocks
    // login, and is a no-op without a real device / notification permission.
    void registerForPushNotifications();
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
