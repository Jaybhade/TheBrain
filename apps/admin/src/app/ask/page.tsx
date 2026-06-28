'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { useAskHistory } from '@/lib/ask-history-context';
import { api } from '@/lib/api';
import type { AskHistoryEntry } from '@/lib/ask-history';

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
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!initializing && !token) {
      router.replace('/login');
    }
  }, [token, initializing, router]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const question = query.trim();
    if (!token || !question) return;
    setError('');
    setLoading(true);
    try {
      const data = await api.ask({ query: question, limit: 8 }, token);
      addEntry(question, data);
      // Clear the input and return focus so the user can ask a follow-up.
      setQuery('');
      textareaRef.current?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setLoading(false);
    }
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
        <p style={{ color: 'var(--accent)', marginTop: 24, fontSize: 14 }}>{error}</p>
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
