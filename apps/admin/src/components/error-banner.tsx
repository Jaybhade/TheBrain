'use client';

/**
 * Inline, red-bordered error banner with an optional "Try again" button (#58).
 * A persistent in-content banner (rather than a transient toast) keeps the
 * failure visible and the retry one click away. The message passed in is always
 * a friendly, leak-free string (see lib/errors.ts) — never raw JSON or a stack.
 */
export function ErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        background: 'rgba(255,77,77,0.1)',
        border: '1px solid rgba(255,77,77,0.4)',
        borderRadius: 6,
        padding: '12px 16px',
        color: '#ff4d4d',
        fontSize: 14,
      }}
    >
      <span style={{ flex: 1 }}>{message}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          style={{
            flexShrink: 0,
            background: 'transparent',
            border: '1px solid var(--accent)',
            borderRadius: 4,
            color: 'var(--accent)',
            cursor: 'pointer',
            fontSize: 13,
            fontWeight: 600,
            padding: '6px 14px',
          }}
        >
          Try again
        </button>
      )}
    </div>
  );
}
