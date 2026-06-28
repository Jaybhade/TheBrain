'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { appendPage, initialPageState, type PageState } from '@/lib/pagination';
import type { Memory } from '@thebrain/types';

const PAGE_SIZE = 20;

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

  const [page, setPage] = useState<PageState<Memory>>(() => initialPageState<Memory>());
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // The latest page state lives in a ref so the IntersectionObserver callback
  // (registered once) always reads the current cursor without re-subscribing.
  const stateRef = useRef(page);
  const loadingMoreRef = useRef(false);

  // Mirror the latest page state into the ref (kept out of render per the
  // refs-during-render lint rule) so loadMore reads the current cursor.
  useEffect(() => {
    stateRef.current = page;
  }, [page]);

  // First page + total count on mount.
  useEffect(() => {
    if (initializing) return;
    if (!token) {
      router.replace('/login');
      return;
    }
    let cancelled = false;
    Promise.all([
      api.listMemories(token, { limit: PAGE_SIZE }),
      api.getAdminStats(token).then(s => s.memoryCount).catch(() => null),
    ])
      .then(([firstPage, count]) => {
        if (cancelled) return;
        setPage(appendPage(initialPageState<Memory>(), firstPage));
        if (count !== null) setTotal(count);
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load memories');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [token, initializing, router]);

  // Fetch + append the next page. Guarded so overlapping scroll events and a
  // null cursor (end of list) never trigger a duplicate or runaway fetch.
  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (!token || loadingMoreRef.current || !current.hasMore || current.cursor === null) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    api.listMemories(token, { limit: PAGE_SIZE, cursor: current.cursor })
      .then(next => setPage(prev => appendPage(prev, next)))
      .catch(err => setError(err instanceof Error ? err.message : 'Failed to load more memories'))
      .finally(() => {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      });
  }, [token]);

  // Infinite scroll: observe a sentinel at the bottom of the list. When it
  // scrolls into view, pull the next page (loadMore self-guards on hasMore).
  useEffect(() => {
    const node = sentinelRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) loadMore();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [loadMore, loading]);

  if (initializing || !token) return null;

  const memories = page.items;
  const reachedEnd = !loading && !page.hasMore && memories.length > 0;

  return (
    <main style={{ maxWidth: 1000, margin: '0 auto', padding: '48px 24px' }}>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', marginBottom: 8 }}>
        MEMORIES
      </p>
      <h1 style={{ fontSize: 32, fontWeight: 700, marginBottom: 8 }}>Memory store</h1>
      <p style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 32, minHeight: 18 }}>
        {total !== null ? `${total.toLocaleString()} ${total === 1 ? 'memory' : 'memories'}` : ''}
      </p>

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

          {/* Infinite-scroll sentinel: the observer fires loadMore when this
              row enters the viewport while another page remains. */}
          <div ref={sentinelRef} style={{ height: 1 }} />

          {loadingMore && (
            <p style={{ color: 'var(--muted)', fontSize: 13, textAlign: 'center', padding: '16px 0' }}>
              Loading more…
            </p>
          )}

          {reachedEnd && (
            <p style={{ color: 'var(--muted)', fontSize: 13, textAlign: 'center', padding: '16px 0' }}>
              You&apos;ve reached the end.
            </p>
          )}
        </div>
      )}
    </main>
  );
}
