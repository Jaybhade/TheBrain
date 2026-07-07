'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { appendPage, initialPageState, type PageState } from '@/lib/pagination';
import {
  activeFilterChips,
  buildFilterParams,
  emptyFilters,
  emptyStateMessage,
  hasActiveFilters,
  type MemoryFilters,
} from '@/lib/memory-filters';
import { MEMORY_TYPES, TIERS, type Memory, type MemoryType, type Tier } from '@thebrain/types';
import { ErrorBanner } from '@/components/error-banner';
import { EmptyState } from '@/components/empty-state';
import { SkeletonRows } from '@/components/skeleton';
import { MemoryDetail } from '@/components/memory-detail';
import { toUserMessage } from '@/lib/errors';

const PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 300;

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
  // Bumped by the error banner's "Try again" to force the load effect to re-run.
  const [reloadKey, setReloadKey] = useState(0);

  // Filter state (#56). `searchInput` is the raw text box; `filters.q` is the
  // debounced value that actually drives fetches, so typing doesn't fire a
  // request per keystroke.
  const [searchInput, setSearchInput] = useState('');
  const [filters, setFilters] = useState<MemoryFilters>(emptyFilters);

  // Detail slide-over (#53). Holds the clicked row's full memory; null = closed.
  // The list stays mounted behind the overlay, so closing restores the exact
  // scroll position with no route change or remount.
  const [selected, setSelected] = useState<Memory | null>(null);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // The latest page state + active filters live in refs so the (registered
  // once) IntersectionObserver callback always reads the current cursor and
  // filters without re-subscribing.
  const stateRef = useRef(page);
  const filtersRef = useRef(filters);
  const loadingMoreRef = useRef(false);

  useEffect(() => {
    stateRef.current = page;
  }, [page]);

  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);

  // Commit one filter axis: reset pagination to page 1 (clear items + cursor)
  // and flip to the loading state so the refetch effect re-runs from offset 0.
  // Called only from event handlers / async timeouts (never synchronously in an
  // effect body), so the resets are allowed. A no-op change is skipped.
  const setFilter = useCallback(<K extends keyof MemoryFilters>(key: K, value: MemoryFilters[K]) => {
    if (filtersRef.current[key] === value) return; // no-op change → no refetch
    setFilters(prev => ({ ...prev, [key]: value }));
    setPage(initialPageState<Memory>());
    setLoading(true);
  }, []);

  // Debounce the search box into the filter state (~300ms). Trim happens in the
  // pure helpers; we store the raw value so the chip/empty-state read the user's
  // text. The setTimeout callback is async, so the resets in `setFilter` are
  // outside the effect body.
  useEffect(() => {
    const id = setTimeout(() => {
      setFilter('q', searchInput);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [searchInput, setFilter]);

  // First page + total count on mount, and a refetch whenever the active filters
  // change. The reset to page 1 (clear items + loading) is done in `applyFilters`
  // before this runs; here we just fetch from offset 0 with the active filters.
  // The total header reflects the full corpus, not the filtered count.
  useEffect(() => {
    if (initializing) return;
    if (!token) {
      router.replace('/login');
      return;
    }
    let cancelled = false;
    const params = buildFilterParams(filters);
    Promise.all([
      api.listMemories(token, { limit: PAGE_SIZE, ...params }),
      total === null
        ? api.getAdminStats(token).then(s => s.memoryCount).catch(() => null)
        : Promise.resolve(total),
    ])
      .then(([firstPage, count]) => {
        if (cancelled) return;
        setError(''); // clear any prior error on a successful (re)load
        setPage(appendPage(initialPageState<Memory>(), firstPage));
        if (count !== null) setTotal(count);
      })
      .catch(err => {
        if (!cancelled) setError(toUserMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
    // `total` is intentionally omitted: it's read inside but only to skip a
    // redundant stats fetch, and including it would refetch the list on count
    // arrival. `reloadKey` forces a manual retry after an error.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, initializing, router, filters, reloadKey]);

  // Fetch + append the next page WITH the active filters. Guarded so overlapping
  // scroll events and a null cursor (end of list) never trigger a duplicate fetch.
  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (!token || loadingMoreRef.current || !current.hasMore || current.cursor === null) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const params = buildFilterParams(filtersRef.current);
    api.listMemories(token, { limit: PAGE_SIZE, cursor: current.cursor, ...params })
      .then(next => setPage(prev => appendPage(prev, next)))
      .catch(err => setError(toUserMessage(err)))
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

  // Clear one filter axis. For text we also reset the (debounced) input box.
  const clearFilter = useCallback((key: keyof MemoryFilters) => {
    if (key === 'q') setSearchInput('');
    setFilter(key, '');
  }, [setFilter]);

  // Retry after a load error: reset to the first page and re-run the load effect.
  const retry = useCallback(() => {
    setError('');
    setPage(initialPageState<Memory>());
    setLoading(true);
    setReloadKey(k => k + 1);
  }, []);

  if (initializing || !token) return null;

  const memories = page.items;
  const reachedEnd = !loading && !page.hasMore && memories.length > 0;
  const filtersActive = hasActiveFilters(filters);
  const chips = activeFilterChips(filters);

  return (
    <main style={{ maxWidth: 1000, margin: '0 auto', padding: '48px 24px' }}>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', marginBottom: 8 }}>
        MEMORIES
      </p>
      <h1 style={{ fontSize: 32, fontWeight: 700, marginBottom: 8 }}>Memory store</h1>
      <p style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 24, minHeight: 18 }}>
        {total !== null ? `${total.toLocaleString()} ${total === 1 ? 'memory' : 'memories'}` : ''}
      </p>

      {/* Filter controls (#56): search text, tier chip group, type dropdown. */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', marginBottom: 16 }}>
        <input
          type="search"
          value={searchInput}
          onChange={e => setSearchInput(e.target.value)}
          placeholder="Search text…"
          aria-label="Search memories"
          style={{
            flex: '1 1 220px',
            minWidth: 180,
            padding: '8px 12px',
            background: 'rgba(255,255,255,0.04)',
            border: '1px solid rgba(255,255,255,0.12)',
            borderRadius: 6,
            color: 'var(--ink)',
            fontSize: 13,
          }}
        />

        <select
          value={filters.type}
          onChange={e => setFilter('type', e.target.value as MemoryType | '')}
          aria-label="Filter by type"
          style={{
            padding: '8px 12px',
            background: 'rgba(255,255,255,0.04)',
            border: '1px solid rgba(255,255,255,0.12)',
            borderRadius: 6,
            color: 'var(--ink)',
            fontSize: 13,
          }}
        >
          <option value="">All types</option>
          {MEMORY_TYPES.map(t => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>
      </div>

      {/* Tier chip group: All + one chip per tier. */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
        {(['', ...TIERS] as Array<Tier | ''>).map(t => {
          const active = filters.tier === t;
          return (
            <button
              key={t || 'all'}
              type="button"
              onClick={() => setFilter('tier', t)}
              style={{
                padding: '5px 12px',
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 600,
                letterSpacing: '.04em',
                textTransform: 'uppercase',
                cursor: 'pointer',
                border: `1px solid ${active ? 'var(--accent)' : 'rgba(255,255,255,0.12)'}`,
                background: active ? 'var(--accent)' : 'transparent',
                color: active ? 'var(--bg, #0a0a0a)' : 'var(--muted)',
              }}
            >
              {t === '' ? 'All' : t}
            </button>
          );
        })}
      </div>

      {/* Active-filter chips: each clears its own axis. */}
      {filtersActive && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 24 }}>
          {chips.map(chip => (
            <span
              key={chip.key}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px 8px 4px 12px',
                borderRadius: 999,
                fontSize: 12,
                background: 'rgba(255,255,255,0.06)',
                border: '1px solid rgba(255,255,255,0.12)',
                color: 'var(--ink)',
              }}
            >
              {chip.label}
              <button
                type="button"
                onClick={() => clearFilter(chip.key)}
                aria-label={`Clear ${chip.key} filter`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 16,
                  height: 16,
                  borderRadius: 999,
                  border: 'none',
                  background: 'rgba(255,255,255,0.1)',
                  color: 'var(--muted)',
                  cursor: 'pointer',
                  fontSize: 11,
                  lineHeight: 1,
                }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {loading && <SkeletonRows count={8} />}

      {error && (
        <div style={{ marginBottom: 16 }}>
          <ErrorBanner message={error} onRetry={retry} />
        </div>
      )}

      {!loading && !error && memories.length === 0 && (
        filtersActive ? (
          <EmptyState
            icon="🔍"
            title="No memories match your filters"
            description={emptyStateMessage(filters)}
          />
        ) : (
          <EmptyState
            icon="🧠"
            title="No memories yet"
            description="Capture your first one from the mobile app or API."
            action={{ label: 'Read the docs', href: 'https://github.com/Jaybhade/TheBrain#readme' }}
          />
        )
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
                    onClick={() => setSelected(mem)}
                    style={{
                      borderBottom: '1px solid rgba(255,255,255,0.04)',
                      background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.015)',
                      cursor: 'pointer',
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

      {/* Detail slide-over (#53): an overlay over the still-mounted list, so
          closing returns to the same scroll position. token is guaranteed
          non-null here (the component early-returns above when it's falsy). */}
      <MemoryDetail
        key={selected?.id ?? 'closed'}
        memory={selected}
        token={token}
        onClose={() => setSelected(null)}
        onDeleted={(id) => {
          // Drop the row in place (no refetch) + close the slide-over (#208).
          setPage(prev => ({ ...prev, items: prev.items.filter(m => m.id !== id) }));
          setTotal(prev => (prev === null ? prev : Math.max(0, prev - 1)));
          setSelected(null);
        }}
      />
    </main>
  );
}
