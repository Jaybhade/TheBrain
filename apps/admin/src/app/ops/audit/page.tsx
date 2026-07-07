'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ADMIN_AUDIT_ACTIONS, type AdminAuditAction, type AuditLogEntry } from '@thebrain/types';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { ErrorBanner } from '@/components/error-banner';
import { Skeleton } from '@/components/skeleton';
import { toUserMessage } from '@/lib/errors';

const PAGE_SIZE = 25;

function fmtWhen(iso: string): string {
  return new Date(iso).toLocaleString([], {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

// Human labels for the trail's action verbs — the raw enum values are terse.
const ACTION_LABEL: Record<AdminAuditAction, string> = {
  role_change: 'Role change',
  session_revoke: 'Session revoke',
  operator_notify: 'Operator notify',
  memory_list_view: 'Memory list view',
  memory_detail_view: 'Memory detail view',
  user_suspend: 'User suspend',
  user_reactivate: 'User reactivate',
  config_change: 'Config change',
  conversation_list_view: 'Conversation list view',
  conversation_detail_view: 'Conversation detail view',
  flag_change: 'Feature flag change',
};

const cell: React.CSSProperties = { padding: '10px 12px', fontSize: 13, borderBottom: '1px solid rgba(255,255,255,0.06)', verticalAlign: 'top' };
const th: React.CSSProperties = { ...cell, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', fontSize: 11, letterSpacing: '.08em' };
const mono: React.CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 };

function short(id: string | null): string {
  return id ? id.slice(0, 8) : '—';
}

function AuditRow({ entry, expanded, onToggle }: { entry: AuditLogEntry; expanded: boolean; onToggle: () => void }) {
  return (
    <>
      <tr onClick={onToggle} style={{ cursor: 'pointer' }}>
        <td style={cell}>{fmtWhen(entry.createdAt)}</td>
        <td style={cell}>{ACTION_LABEL[entry.action] ?? entry.action}</td>
        <td style={{ ...cell, ...mono }} title={entry.actorUserId}>{short(entry.actorUserId)}</td>
        <td style={{ ...cell, ...mono }} title={entry.targetUserId ?? undefined}>{short(entry.targetUserId)}</td>
        <td style={{ ...cell, ...mono }} title={entry.targetRef ?? undefined}>{short(entry.targetRef)}</td>
        <td style={{ ...cell, color: 'var(--muted)' }}>{expanded ? '▾' : '▸'}</td>
      </tr>
      {expanded && (
        <tr>
          <td style={{ ...cell, background: 'rgba(255,255,255,0.02)' }} colSpan={6}>
            <pre style={{ ...mono, margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--muted)' }}>
              {JSON.stringify(entry.detail, null, 2)}
            </pre>
          </td>
        </tr>
      )}
    </>
  );
}

export default function AuditPage() {
  const { token, initializing } = useAuth();
  const router = useRouter();

  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  // Stack of cursors that produced each already-loaded page, for "Prev".
  const [history, setHistory] = useState<(string | null)[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [actionFilter, setActionFilter] = useState<AdminAuditAction | ''>('');
  const [actorFilter, setActorFilter] = useState('');
  const [targetFilter, setTargetFilter] = useState('');

  const load = useCallback(
    async (fromCursor: string | null) => {
      if (!token) return;
      setLoading(true);
      setError('');
      try {
        const data = await api.listAudit(token, {
          limit: PAGE_SIZE,
          cursor: fromCursor ?? undefined,
          action: actionFilter || undefined,
          actor: actorFilter.trim() || undefined,
          target: targetFilter.trim() || undefined,
        });
        setEntries(data.entries);
        setCursor(data.nextCursor);
      } catch (err) {
        setError(toUserMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [token, actionFilter, actorFilter, targetFilter],
  );

  // Initial load / auth gate.
  useEffect(() => {
    if (initializing) return;
    if (!token) {
      router.replace('/login');
      return;
    }
    let cancelled = false;
    async function first(authToken: string) {
      setLoading(true);
      setError('');
      try {
        const data = await api.listAudit(authToken, { limit: PAGE_SIZE });
        if (!cancelled) {
          setEntries(data.entries);
          setCursor(data.nextCursor);
          setHistory([]);
        }
      } catch (err) {
        if (!cancelled) setError(toUserMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void first(token);
    return () => { cancelled = true; };
  }, [token, initializing, router]);

  const applyFilters = useCallback(() => {
    setHistory([]);
    setExpandedId(null);
    void load(null);
  }, [load]);

  const nextPage = useCallback(() => {
    if (!cursor) return;
    setHistory(prev => [...prev, cursor]);
    setExpandedId(null);
    void load(cursor);
  }, [cursor, load]);

  const prevPage = useCallback(() => {
    setHistory(prev => {
      const next = prev.slice(0, -1);
      const target = next.length > 0 ? next[next.length - 1]! : null;
      setExpandedId(null);
      void load(target);
      return next;
    });
  }, [load]);

  if (initializing || !token) return null;

  const pageNum = history.length + 1;

  return (
    <main style={{ maxWidth: 1100, margin: '0 auto', padding: '48px 24px' }}>
      <Link href="/ops" style={{ color: 'var(--muted)', fontSize: 13, textDecoration: 'none' }}>← Ops</Link>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', margin: '12px 0 8px' }}>AUDIT</p>
      <h1 style={{ fontSize: 32, fontWeight: 700, marginBottom: 8 }}>Audit trail</h1>
      <p style={{ color: 'var(--muted)', marginBottom: 24, fontSize: 14 }}>
        One append-only record of every privileged action — role changes, session revokes, cross-user memory reads, and operator notifications. Newest first.
      </p>

      {/* Filters */}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 20 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--muted)' }}>
          ACTION
          <select
            value={actionFilter}
            onChange={e => setActionFilter(e.target.value as AdminAuditAction | '')}
            style={inputStyle}
          >
            <option value="">All actions</option>
            {ADMIN_AUDIT_ACTIONS.map(a => (
              <option key={a} value={a}>{ACTION_LABEL[a] ?? a}</option>
            ))}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--muted)' }}>
          ACTOR (user id)
          <input value={actorFilter} onChange={e => setActorFilter(e.target.value)} placeholder="uuid" style={inputStyle} />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--muted)' }}>
          TARGET (user id)
          <input value={targetFilter} onChange={e => setTargetFilter(e.target.value)} placeholder="uuid" style={inputStyle} />
        </label>
        <button onClick={applyFilters} disabled={loading} style={pagerStyle(loading)}>Apply</button>
      </div>

      {error && (
        <div style={{ marginBottom: 16 }}>
          <ErrorBanner message={error} onRetry={() => void load(history.length > 0 ? history[history.length - 1]! : null)} />
        </div>
      )}

      {loading ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} height={36} />)}
        </div>
      ) : entries.length === 0 ? (
        <p style={{ color: 'var(--muted)', fontSize: 14 }}>No audit events match these filters.</p>
      ) : (
        <>
          <div style={{ overflowX: 'auto', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 8 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 860 }}>
              <thead>
                <tr>
                  <th style={th}>When</th>
                  <th style={th}>Action</th>
                  <th style={th}>Actor</th>
                  <th style={th}>Target user</th>
                  <th style={th}>Target ref</th>
                  <th style={th}></th>
                </tr>
              </thead>
              <tbody>
                {entries.map(e => (
                  <AuditRow
                    key={e.id}
                    entry={e}
                    expanded={expandedId === e.id}
                    onToggle={() => setExpandedId(prev => (prev === e.id ? null : e.id))}
                  />
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 16, fontSize: 13, color: 'var(--muted)' }}>
            <span>page {pageNum}</span>
            <span style={{ flex: 1 }} />
            <button onClick={prevPage} disabled={history.length === 0 || loading} style={pagerStyle(history.length === 0 || loading)}>
              ← Prev
            </button>
            <button onClick={nextPage} disabled={!cursor || loading} style={pagerStyle(!cursor || loading)}>
              Next →
            </button>
          </div>
        </>
      )}
    </main>
  );
}

const inputStyle: React.CSSProperties = {
  background: 'var(--panel)',
  border: '1px solid rgba(255,255,255,0.15)',
  borderRadius: 4,
  color: 'var(--ink)',
  fontSize: 13,
  padding: '6px 10px',
  minWidth: 180,
};

function pagerStyle(disabled: boolean): React.CSSProperties {
  return {
    background: 'none',
    border: '1px solid rgba(255,255,255,0.15)',
    borderRadius: 4,
    color: 'var(--ink)',
    cursor: disabled ? 'not-allowed' : 'pointer',
    fontSize: 13,
    padding: '6px 14px',
    opacity: disabled ? 0.4 : 1,
  };
}
