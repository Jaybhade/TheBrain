'use client';

import { createContext, useContext, useState, useCallback, type ReactNode } from 'react';
import type { AuthResult, LoginRequest, User } from '@thebrain/types';
import { api } from './api';

interface AuthContextValue {
  token: string | null;
  user: User | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function readStoredToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem('thebrain_token');
}

function readStoredUser(): User | null {
  if (typeof window === 'undefined') return null;
  const raw = localStorage.getItem('thebrain_user');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as User;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => readStoredToken());
  const [user, setUser] = useState<User | null>(() => readStoredUser());

  const login = useCallback(async (email: string, password: string) => {
    const result = await api.login({ email, password } satisfies LoginRequest);
    const { tokens, user: authUser } = result as AuthResult;
    setToken(tokens.accessToken);
    setUser(authUser);
    localStorage.setItem('thebrain_token', tokens.accessToken);
    localStorage.setItem('thebrain_user', JSON.stringify(authUser));
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    localStorage.removeItem('thebrain_token');
    localStorage.removeItem('thebrain_user');
  }, []);

  return (
    <AuthContext.Provider value={{ token, user, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
