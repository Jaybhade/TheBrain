'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import type {
  AdminConversationDetail,
  AdminConversationSummary,
  AdminConversationTurnView,
  ConfidenceBand,
} from '@thebrain/types';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { ErrorBanner } from '@/components/error-banner';
import { Skeleton } from '@/components/skeleton';
import { toUserMessage } from '@/lib/errors';

/**
 * Operator cross-user ask-conversation view (#266, epic #90) — the recall-quality
 * debugging surface. SUPERADMIN-only, READ-ONLY, and audited server-side on every
 * read. Drill-in from the user list (#62/#253): thread list → transcript with a
 * per-turn confidence band and cited-memory links into the #253 memory browser.
 * Turns that cited a PRIVATE memory come back redacted (content null, `redacted`)
 * — the SAME §2.2 fence policy #253 landed for the memory browser — and are
 * labelled here, never rendered with content.
 */

const PAGE_SIZE = 25;

function fmtDateTime(iso: string): string {
  return new Date(iso).toLocaleString([], {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

/** Colour + label for a §05.6 recall confidence band. */
function bandStyle(band: ConfidenceBand | null): { label: string; color: string } {
  switch (band) {
    case 'answer': return { label: 'answer', color: '#3fb950' };
    case 'hedge_clarify': return { label: 'hedge / clarify', color: 'var(--live)' };
    case 'miss': return { label: 'miss', color: '#e5808f' };
    default: return { label: '—', color: 'var(--muted)' };
  }
}

function ConfidenceBadge({ band }: { band: ConfidenceBand | null }) {
  const { label, color } = bandStyle(band);
  return (
    <span
      style={{
        fontSize: 11, fontWeight: 600, letterSpacing: '.06em', textTransform: 'uppercase',
        padding: '2px 8px', borderRadius: 999, color, border: `1px solid ${color}`,
      }}
    >
      {label}
    </span>
  );
}

/** One turn in the transcript. Redacted (private-citation) turns show a fence label. */
function Turn({ turn }: { turn: AdminConversationTurnView }) {
  const isUser = turn.role === 'user';
  return (
    <div
      style={{
        border: '1px solid rgba(255,255,255,0.08)',
        borderRadius: 8,
        padding: 16,
        marginBottom: 12,
        background: isUser ? 'transparent' : 'rgba(255,255,255,0.02)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.08em', textTransform: 'uppercase', color: isUser ? 'var(--muted)' : 'var(--accent)' }}>
          {isUser ? 'User' : 'Assistant'}
        </span>
        {!isUser && <ConfidenceBadge band={turn.confidenceBand} />}
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{fmtDateTime(turn.createdAt)}</span>
      </div>

      {turn.redacted ? (
        <p style={{ fontSize: 13, color: 'var(--muted)', fontStyle: 'italic', margin: 0 }}>
          🔒 Redacted — this turn cited a private memory. Its content is fenced from the operator (§2.2).
        </p>
      ) : (
        <p style={{ fontSize: 14, color: 'var(--ink)', margin: 0, whiteSpace: 'pre-wrap' }}>{turn.content}</p>
      )}

      {turn.citedMemories.length > 0 && (
        <div style={{ marginTop: 12, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.06em' }}>Cited</span>
          {turn.citedMemories.map((c) => (
            // A citation chip: private ones are labelled and never link to content;
            // non-private ones surface the memory id (the operator cross-user memory
            // browser UI — the #253 endpoint's front-end — is a follow-on; the id
            // keys into it once it lands).
            <span
              key={c.id}
              title={c.redacted ? 'Private memory — content fenced from the operator' : `Memory ${c.id}`}
              style={{
                fontSize: 12,
                padding: '2px 8px',
                borderRadius: 4,
                color: c.redacted ? 'var(--muted)' : 'var(--accent)',
                border: '1px solid rgba(255,255,255,0.12)',
                fontFamily: c.redacted ? 'inherit' : 'monospace',
              }}
            >
              {c.redacted ? '🔒 private' : `${c.id.slice(0, 8)}…`}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export default function UserConversationsPage() {
  const { token, initializing } = useAuth();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const userId = params.id;

  const [rows, setRows] = useState<AdminConversationSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  // Transcript drill-in: the selected conversation's full detail; null = list view.
  const [detail, setDetail] = useState<AdminConversationDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    if (initializing) return;
    if (!token) {
      router.replace('/login');
      return;
    }
    let cancelled = false;
    // Wrapped in an async function so no setState fires synchronously in the
    // effect body (the react-hooks/set-state-in-effect rule) — mirrors the
    // users page's first-page fetch pattern.
    async function fetchFirstPage(authToken: string) {
      setLoading(true);
      try {
        const data = await api.listUserConversations(authToken, userId, { limit: PAGE_SIZE });
        if (!cancelled) {
          setError('');
          setRows(data.conversations);
          setNextCursor(data.nextCursor);
        }
      } catch (err) {
        if (!cancelled) setError(toUserMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void fetchFirstPage(token);
    return () => { cancelled = true; };
  }, [token, initializing, router, userId]);

  const loadMore = useCallback(() => {
    if (!token || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    api.listUserConversations(token, userId, { limit: PAGE_SIZE, cursor: nextCursor })
      .then((data) => {
        setRows((prev) => [...prev, ...data.conversations]);
        setNextCursor(data.nextCursor);
      })
      .catch((err) => setError(toUserMessage(err)))
      .finally(() => setLoadingMore(false));
  }, [token, userId, nextCursor, loadingMore]);

  const openConversation = useCallback((id: string) => {
    if (!token) return;
    setDetailLoading(true);
    setError('');
    api.getUserConversation(token, userId, id)
      .then(setDetail)
      .catch((err) => setError(toUserMessage(err)))
      .finally(() => setDetailLoading(false));
  }, [token, userId]);

  if (initializing || !token) return null;

  return (
    <main style={{ maxWidth: 900, margin: '0 auto', padding: '48px 24px' }}>
      <Link href="/ops/users" style={{ color: 'var(--muted)', fontSize: 13, textDecoration: 'none' }}>← Users</Link>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', margin: '12px 0 8px' }}>CONVERSATIONS</p>
      <h1 style={{ fontSize: 32, fontWeight: 700, marginBottom: 8 }}>Ask conversations</h1>
      <p style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 24 }}>
        Read-only, audited operator view (#266). User <code style={{ color: 'var(--ink)' }}>{userId.slice(0, 8)}…</code>
      </p>

      {error && (
        <div style={{ marginBottom: 16 }}>
          <ErrorBanner message={error} onRetry={() => setError('')} />
        </div>
      )}

      {detail ? (
        <>
          <button
            onClick={() => setDetail(null)}
            style={{ background: 'none', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 4, color: 'var(--ink)', cursor: 'pointer', fontSize: 13, padding: '6px 14px', marginBottom: 20 }}
          >
            ← Back to threads
          </button>
          <h2 style={{ fontSize: 20, fontWeight: 600, marginBottom: 4 }}>{detail.title ?? 'Untitled thread'}</h2>
          <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 20 }}>
            Started {fmtDateTime(detail.createdAt)} · {detail.turns.length} turn{detail.turns.length === 1 ? '' : 's'}
          </p>
          {detail.turns.map((t) => <Turn key={t.id} turn={t} />)}
        </>
      ) : loading ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} height={44} />)}
        </div>
      ) : rows.length === 0 ? (
        <p style={{ color: 'var(--muted)', fontSize: 14 }}>This user has no ask conversations.</p>
      ) : (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {rows.map((c) => (
              <button
                key={c.id}
                onClick={() => openConversation(c.id)}
                disabled={detailLoading}
                style={{
                  textAlign: 'left',
                  background: 'rgba(255,255,255,0.02)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: 8,
                  padding: '14px 16px',
                  cursor: detailLoading ? 'wait' : 'pointer',
                  color: 'var(--ink)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <span style={{ fontSize: 14, fontWeight: 600, flex: 1 }}>{c.title ?? 'Untitled thread'}</span>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                    {c.turnCount} turn{c.turnCount === 1 ? '' : 's'}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  Last active {fmtDateTime(c.lastTurnAt)}
                </div>
              </button>
            ))}
          </div>
          {nextCursor && (
            <button
              onClick={loadMore}
              disabled={loadingMore}
              style={{ marginTop: 16, background: 'none', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 4, color: 'var(--ink)', cursor: loadingMore ? 'not-allowed' : 'pointer', fontSize: 13, padding: '8px 16px' }}
            >
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
        </>
      )}
    </main>
  );
}
