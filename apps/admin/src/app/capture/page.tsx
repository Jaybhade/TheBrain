'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { CAPTURE_SOFT_LIMIT, captureValidity } from '@/lib/capture';
import { ErrorBanner } from '@/components/error-banner';
import { toUserMessage } from '@/lib/errors';

/** The most recent successful capture, surfaced as a dismissible success toast. */
interface CaptureSuccess {
  memoryId: string;
}

export default function CapturePage() {
  const { token, initializing } = useAuth();
  const router = useRouter();

  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState<CaptureSuccess | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!initializing && !token) {
      router.replace('/login');
    }
  }, [token, initializing, router]);

  const { canSubmit, overSoftLimit, length } = captureValidity(text);

  const submit = useCallback(async () => {
    const trimmed = text.trim();
    if (!token || !trimmed) return;
    setError('');
    setSuccess(null);
    setLoading(true);
    try {
      const res = await api.capture(
        { text: trimmed, source: 'text', idempotencyKey: crypto.randomUUID(), isPrivate: false },
        token,
      );
      // ACK carries the durable id + accepted:true; clear the form for the next note.
      setSuccess({ memoryId: res.memoryId });
      setText('');
      textareaRef.current?.focus();
    } catch (err) {
      setError(toUserMessage(err));
    } finally {
      setLoading(false);
    }
  }, [text, token]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void submit();
  }

  if (initializing || !token) return null;

  const counterColor = overSoftLimit ? 'var(--accent)' : 'var(--muted)';

  return (
    <main style={{ maxWidth: 760, margin: '0 auto', padding: '48px 24px' }}>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', marginBottom: 8 }}>
        CAPTURE
      </p>
      <h1 style={{ fontSize: 32, fontWeight: 700, marginBottom: 32 }}>Capture a memory</h1>

      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <textarea
          ref={textareaRef}
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder="What do you want to remember?"
          rows={5}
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ fontSize: 12, color: counterColor }}>
            {length.toLocaleString()}
            {overSoftLimit && ` — over the ${CAPTURE_SOFT_LIMIT.toLocaleString()}-char soft limit`}
          </span>
          <span style={{ flex: 1 }} />
          <button
            type="submit"
            disabled={loading || !canSubmit}
            style={{
              background: 'var(--accent)',
              border: 'none',
              borderRadius: 4,
              color: '#fff',
              cursor: loading || !canSubmit ? 'not-allowed' : 'pointer',
              fontSize: 14,
              fontWeight: 600,
              opacity: loading || !canSubmit ? 0.6 : 1,
              padding: '10px 24px',
            }}
          >
            {loading ? 'Capturing…' : 'Capture'}
          </button>
        </div>
      </form>

      {error && (
        <div style={{ marginTop: 24 }}>
          <ErrorBanner message={error} onRetry={() => void submit()} />
        </div>
      )}

      {success && (
        <div
          role="status"
          style={{
            marginTop: 24,
            background: 'var(--panel)',
            border: '1px solid rgba(46, 160, 67, 0.4)',
            borderRadius: 8,
            padding: '16px 20px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <span style={{ color: '#3fb950', fontSize: 18 }}>✓</span>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 14, fontWeight: 600 }}>Captured — accepted</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
              Memory <code style={{ color: 'var(--ink)' }}>{success.memoryId}</code> · appears in{' '}
              <Link href="/memories" style={{ color: 'var(--accent)' }}>Memories</Link> after the next refresh
            </div>
          </div>
          <button
            onClick={() => setSuccess(null)}
            aria-label="Dismiss"
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--muted)',
              cursor: 'pointer',
              fontSize: 16,
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>
      )}
    </main>
  );
}
