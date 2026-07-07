'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import type { ReactNode } from 'react';
import { AuthProvider, useAuth } from '@/lib/auth-context';
import { AskHistoryProvider } from '@/lib/ask-history-context';

function Nav() {
  const { token, logout } = useAuth();
  const pathname = usePathname();
  const router = useRouter();

  function handleLogout() {
    logout();
    router.replace('/login');
  }

  const linkStyle = (href: string): React.CSSProperties => ({
    color: pathname === href ? 'var(--ink)' : 'var(--muted)',
    textDecoration: 'none',
    fontSize: 14,
    fontWeight: pathname === href ? 600 : 400,
    letterSpacing: '.04em',
    transition: 'color 0.15s',
  });

  return (
    <nav
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 24,
        padding: '0 24px',
        height: 52,
        borderBottom: '1px solid rgba(255,255,255,0.06)',
        background: 'var(--panel)',
      }}
    >
      <Link
        href="/"
        style={{
          color: 'var(--accent)',
          fontWeight: 700,
          fontSize: 14,
          textDecoration: 'none',
          letterSpacing: '.1em',
        }}
      >
        TheBrain
      </Link>
      <span style={{ flex: 1 }} />
      <Link href="/capture" style={linkStyle('/capture')}>Capture</Link>
      <Link href="/ask" style={linkStyle('/ask')}>Ask</Link>
      <Link href="/memories" style={linkStyle('/memories')}>Memories</Link>
      <Link href="/ops" style={linkStyle('/ops')}>Ops</Link>
      {token && (
        <button
          onClick={handleLogout}
          style={{
            background: 'none',
            border: '1px solid rgba(255,255,255,0.12)',
            color: 'var(--muted)',
            cursor: 'pointer',
            fontSize: 13,
            padding: '4px 12px',
            borderRadius: 4,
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
      <AskHistoryProvider>
        <Nav />
        {children}
      </AskHistoryProvider>
    </AuthProvider>
  );
}
