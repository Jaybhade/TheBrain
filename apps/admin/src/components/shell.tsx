'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { AuthProvider, useAuth } from '../lib/auth-context';

function Nav() {
  const { user, logout } = useAuth();

  return (
    <nav
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 24,
        padding: '12px 24px',
        borderBottom: '1px solid rgba(133,149,163,0.2)',
        background: 'var(--panel)',
        fontSize: 13,
      }}
    >
      <span style={{ color: 'var(--accent)', letterSpacing: '.2em', fontWeight: 600 }}>
        MNEMO://ADMIN
      </span>
      <Link href="/" style={{ color: 'var(--muted)', textDecoration: 'none' }}>
        Home
      </Link>
      <Link href="/ask" style={{ color: 'var(--muted)', textDecoration: 'none' }}>
        Ask
      </Link>
      <Link href="/memories" style={{ color: 'var(--muted)', textDecoration: 'none' }}>
        Memories
      </Link>
      <Link href="/ops" style={{ color: 'var(--muted)', textDecoration: 'none' }}>
        Ops
      </Link>
      {user && (
        <button
          onClick={logout}
          style={{
            marginLeft: 'auto',
            background: 'none',
            border: '1px solid rgba(133,149,163,0.4)',
            color: 'var(--muted)',
            padding: '4px 12px',
            borderRadius: 4,
            cursor: 'pointer',
            fontSize: 12,
          }}
        >
          Logout
        </button>
      )}
    </nav>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <AuthProvider>
      <Nav />
      {children}
    </AuthProvider>
  );
}
