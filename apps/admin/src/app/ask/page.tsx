'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import type { AskResponse, Citation } from '@thebrain/types';

function tierColor(tier: string): string {
  switch (tier) {
    case 'hot': return 'var(--accent)';
    case 'warm': return 'var(--live)';
    default: return 'var(--muted)';
  }
}

function CitationCard({ citation }: { citation: Citation }) {
  const { memory, score } = citation;
  const truncated = memory.text.length > 120 ? memory.text.slice(0, 120) + '…' : memory.text;

  return (
    <div
      style={{
        background: 'var(--panel)',
        border: '1px solid rgba(255,255,255,0.07)',
        borderRadius: 6,
        padding: '14px 16px',
        cursor: 'default',
      }}
    >
      <p style={{ fontSize: 14, lineHeight: 1.5, margin: 0, color: 'var(--ink)' }}>{truncated}</p>
      <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' }}>
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: '.08em',
            color: tierColor(memory.tier),
            border: `1px solid ${tierColor(memory.tier)}`,
            borderRadius: 3,
            padding: '2px 6px',
            textTransform: 'uppercase',
          }}
        >
          {memory.tier}
        </span>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{memory.type}</span>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--muted)' }}>
          score {score.toFixed(3)}
        </span>
      </div>
    </div>
  );
}

export default function AskPage() {
  const { token, initializing } = useAuth();
  const router = useRouter();

  const [query, setQuery] = useState('');
  const [result, setResult] = useState<AskResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!initializing && !token) {
      router.replace('/login');
    }
  }, [token, initializing, router]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!token || !query.trim()) return;
    setError('');
    setResult(null);
    setLoading(true);
    try {
      const data = await api.ask({ query: query.trim(), limit: 8 }, token);
      setResult(data);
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

      {result && (
        <div style={{ marginTop: 40 }}>
          {/* Answer */}
          <div
            style={{
              background: 'var(--panel)',
              border: '1px solid rgba(255,255,255,0.08)',
              borderRadius: 8,
              padding: '24px 24px 20px',
              marginBottom: 32,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
              <h2 style={{ fontSize: 13, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.1em', margin: 0 }}>
                Answer
              </h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>Confidence</span>
                <div
                  style={{
                    width: 80,
                    height: 6,
                    background: 'rgba(255,255,255,0.1)',
                    borderRadius: 3,
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${(result.confidence * 100).toFixed(0)}%`,
                      height: '100%',
                      background: result.confidence > 0.7 ? 'var(--live)' : result.confidence > 0.4 ? 'var(--accent)' : 'var(--muted)',
                      borderRadius: 3,
                    }}
                  />
                </div>
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: result.confidence > 0.7 ? 'var(--live)' : result.confidence > 0.4 ? 'var(--accent)' : 'var(--muted)',
                  }}
                >
                  {(result.confidence * 100).toFixed(0)}%
                </span>
              </div>
            </div>
            <p style={{ fontSize: 16, lineHeight: 1.7, margin: 0 }}>{result.answer}</p>
          </div>

          {/* Citations */}
          {result.citations.length > 0 && (
            <div>
              <h2
                style={{
                  fontSize: 13,
                  color: 'var(--muted)',
                  textTransform: 'uppercase',
                  letterSpacing: '.1em',
                  marginBottom: 16,
                }}
              >
                Citations ({result.citations.length})
              </h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {result.citations.map((c, i) => (
                  <CitationCard key={c.memory.id ?? i} citation={c} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </main>
  );
}
