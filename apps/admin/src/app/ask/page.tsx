'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { useAskHistory } from '@/lib/ask-history-context';
import { api } from '@/lib/api';
import { historyToTurns, type AskHistoryEntry } from '@/lib/ask-history';
import { ErrorBanner } from '@/components/error-banner';
import { EmptyState } from '@/components/empty-state';
import { Skeleton } from '@/components/skeleton';
import { toUserMessage } from '@/lib/errors';

function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** One question/answer pair in the session history list. */
function HistoryItem({ entry }: { entry: AskHistoryEntry }) {
  return (
    <div
      style={{
        background: 'var(--panel)',
        border: '1px solid rgba(255,255,255,0.08)',
        borderRadius: 8,
        padding: '18px 20px',
      }}
    >
      {/* Question */}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 10 }}>
        <span
          style={{
            fontSize: 11,
            color: 'var(--accent)',
            letterSpacing: '.2em',
            textTransform: 'uppercase',
          }}
        >
          You
        </span>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--muted)' }}>
          {formatTimestamp(entry.timestamp)}
        </span>
      </div>
      <p style={{ fontSize: 15, lineHeight: 1.5, margin: '0 0 16px', color: 'var(--ink)' }}>
        {entry.question}
      </p>

      {/* Answer */}
      <div
        style={{
          fontSize: 11,
          color: 'var(--muted)',
          letterSpacing: '.1em',
          textTransform: 'uppercase',
          marginBottom: 8,
        }}
      >
        Answer
      </div>
      <p style={{ fontSize: 15, lineHeight: 1.7, margin: '0 0 12px' }}>{entry.answer}</p>
      <span style={{ fontSize: 11, color: 'var(--muted)' }}>
        {entry.citationCount} {entry.citationCount === 1 ? 'citation' : 'citations'}
      </span>
    </div>
  );
}

export default function AskPage() {
  const { token, initializing } = useAuth();
  const { history, addEntry } = useAskHistory();
  const router = useRouter();

  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // True when the most recent answer cited zero memories — surfaces a hint.
  const [noResults, setNoResults] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Remember the last question so the error banner's "Try again" can re-run it.
  const lastQuestionRef = useRef('');

  useEffect(() => {
    if (!initializing && !token) {
      router.replace('/login');
    }
  }, [token, initializing, router]);

  const runQuery = useCallback(
    async (question: string) => {
      if (!token || !question) return;
      lastQuestionRef.current = question;
      setError('');
      setNoResults(false);
      setLoading(true);
      try {
        // Multi-turn ask (#55): send the recent session history as context so
        // follow-ups resolve. The server trims again to its own token budget.
        const conversationHistory = historyToTurns(history);
        const data = await api.ask({ query: question, limit: 8, conversationHistory }, token);
        addEntry(question, data);
        setNoResults(data.citations.length === 0);
        // Clear the input and return focus so the user can ask a follow-up.
        setQuery('');
        textareaRef.current?.focus();
      } catch (err) {
        // Never leak raw JSON / a stack trace — always a friendly message.
        setError(toUserMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [token, addEntry, history],
  );

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void runQuery(query.trim());
  }

  if (initializing || !token) return null;

  return (
    <main style={{ maxWidth: 760, margin: '0 auto', padding: '48px 24px' }}>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', marginBottom: 8 }}>
        ASK
      </p>
      <h1 style={{ fontSize: 32, fontWeight: 700, marginBottom: 32 }}>Ask your memory</h1>

      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <textarea
          ref={textareaRef}
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="What do you want to recall?"
          rows={3}
          style={{
            background: 'var(--panel)',
            border: '1px solid rgba(255,255,255,0.1)',
            borderRadius: 6,
            color: 'var(--ink)',
            fontSize: 15,
            padding: '14px 16px',
            resize: 'vertical',
            outline: 'none',
            fontFamily: 'inherit',
            lineHeight: 1.5,
          }}
        />
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="submit"
            disabled={loading || !query.trim()}
            style={{
              background: 'var(--accent)',
              border: 'none',
              borderRadius: 4,
              color: '#fff',
              cursor: loading || !query.trim() ? 'not-allowed' : 'pointer',
              fontSize: 14,
              fontWeight: 600,
              opacity: loading || !query.trim() ? 0.6 : 1,
              padding: '10px 24px',
            }}
          >
            {loading ? 'Thinking…' : 'Ask'}
          </button>
        </div>
      </form>

      {error && (
        <div style={{ marginTop: 24 }}>
          {/* The ref is read inside the handler (never during render); runQuery
              no-ops on an empty question, so passing it unconditionally is safe. */}
          <ErrorBanner message={error} onRetry={() => void runQuery(lastQuestionRef.current)} />
        </div>
      )}

      {/* In-flight answer skeleton so the wait shows structure, not a blank flash. */}
      {loading && (
        <div
          style={{
            marginTop: 24,
            background: 'var(--panel)',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: 8,
            padding: '18px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <Skeleton width={120} height={12} />
          <Skeleton height={16} />
          <Skeleton width="80%" height={16} />
        </div>
      )}

      {/* Zero-result hint for the latest query (the answer is still recorded in history). */}
      {!loading && !error && noResults && (
        <div style={{ marginTop: 24 }}>
          <EmptyState
            icon="🔍"
            title="No memories found for this query"
            description="Try capturing more context first, then ask again."
          />
        </div>
      )}

      {history.length > 0 && (
        <div style={{ marginTop: 40 }}>
          <h2
            style={{
              fontSize: 13,
              color: 'var(--muted)',
              textTransform: 'uppercase',
              letterSpacing: '.1em',
              marginBottom: 16,
            }}
          >
            History ({history.length})
          </h2>
          {/* Scrollable so a long session doesn't grow the page unbounded;
              most-recent sits at the bottom (the natural reading order). */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
              maxHeight: '60vh',
              overflowY: 'auto',
            }}
          >
            {history.map((entry) => (
              <HistoryItem key={entry.id} entry={entry} />
            ))}
          </div>
        </div>
      )}
    </main>
  );
}
