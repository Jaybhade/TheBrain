'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import type { Memory } from '@thebrain/types';

function tierColor(tier: string): string {
  switch (tier) {
    case 'hot': return 'var(--accent)';
    case 'warm': return 'var(--live)';
    default: return 'var(--muted)';
  }
}

function HeatBar({ heat }: { heat: number }) {
  return (
    <div
      style={{
        width: 60,
        height: 5,
        background: 'rgba(255,255,255,0.1)',
        borderRadius: 3,
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          width: `${(heat * 100).toFixed(0)}%`,
          height: '100%',
          background: heat > 0.6 ? 'var(--accent)' : heat > 0.3 ? 'var(--live)' : 'var(--muted)',
          borderRadius: 3,
        }}
      />
    </div>
  );
}

export default function MemoriesPage() {
  const { token, initializing } = useAuth();
  const router = useRouter();

  const [memories, setMemories] = useState<Memory[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (initializing) return;
    if (!token) {
      router.replace('/login');
      return;
    }
    let cancelled = false;
    api.listMemories(token, 20)
      .then(result => {
        if (!cancelled) setMemories(result.items);
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load memories');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [token, initializing, router]);

  if (initializing || !token) return null;

  return (
    <main style={{ maxWidth: 1000, margin: '0 auto', padding: '48px 24px' }}>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', marginBottom: 8 }}>
        MEMORIES
      </p>
      <h1 style={{ fontSize: 32, fontWeight: 700, marginBottom: 32 }}>Memory store</h1>

      {loading && (
        <p style={{ color: 'var(--muted)', fontSize: 14 }}>Loading…</p>
      )}

      {error && (
        <p style={{ color: 'var(--accent)', fontSize: 14 }}>{error}</p>
      )}

      {!loading && !error && memories.length === 0 && (
        <p style={{ color: 'var(--muted)', fontSize: 14 }}>No memories found.</p>
      )}

      {!loading && memories.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                {['Text', 'Type', 'Tier', 'Heat', 'Created'].map(col => (
                  <th
                    key={col}
                    style={{
                      textAlign: 'left',
                      padding: '8px 12px',
                      color: 'var(--muted)',
                      fontWeight: 500,
                      textTransform: 'uppercase',
                      letterSpacing: '.08em',
                      fontSize: 11,
                    }}
                  >
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {memories.map((mem, i) => {
                const truncated = mem.text.length > 80 ? mem.text.slice(0, 80) + '…' : mem.text;
                const date = new Date(mem.createdAt).toLocaleDateString('en-US', {
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                });
                return (
                  <tr
                    key={mem.id}
                    style={{
                      borderBottom: '1px solid rgba(255,255,255,0.04)',
                      background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.015)',
                    }}
                  >
                    <td style={{ padding: '12px', color: 'var(--ink)', maxWidth: 400 }}>{truncated}</td>
                    <td style={{ padding: '12px', color: 'var(--muted)', whiteSpace: 'nowrap' }}>{mem.type}</td>
                    <td style={{ padding: '12px', whiteSpace: 'nowrap' }}>
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 600,
                          letterSpacing: '.06em',
                          color: tierColor(mem.tier),
                          textTransform: 'uppercase',
                        }}
                      >
                        {mem.tier}
                      </span>
                    </td>
                    <td style={{ padding: '12px' }}>
                      <HeatBar heat={mem.heat} />
                    </td>
                    <td style={{ padding: '12px', color: 'var(--muted)', whiteSpace: 'nowrap' }}>{date}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
