'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';

type EmptyStateAction = {
  label: string;
  /** Internal route (Next <Link>) or absolute URL (opens in a new tab). */
  href: string;
};

/**
 * Centered, low-key "nothing here yet" panel (#58). Used for the zero-memories
 * state and the no-results state on /ask. Purely presentational.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: EmptyStateAction;
}) {
  const isExternal = action ? /^https?:\/\//.test(action.href) : false;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        gap: 12,
        padding: '56px 24px',
        background: 'var(--panel)',
        border: '1px solid rgba(255,255,255,0.07)',
        borderRadius: 8,
      }}
    >
      {icon != null && (
        <div style={{ fontSize: 32, lineHeight: 1, opacity: 0.7 }} aria-hidden>
          {icon}
        </div>
      )}
      <p style={{ fontSize: 16, fontWeight: 600, margin: 0, color: 'var(--ink)' }}>{title}</p>
      {description && (
        <p style={{ fontSize: 14, color: 'var(--muted)', margin: 0, maxWidth: 420, lineHeight: 1.6 }}>
          {description}
        </p>
      )}
      {action &&
        (isExternal ? (
          <a
            href={action.href}
            target="_blank"
            rel="noreferrer"
            style={{
              marginTop: 4,
              fontSize: 13,
              fontWeight: 600,
              color: 'var(--accent)',
              textDecoration: 'none',
              border: '1px solid var(--accent)',
              borderRadius: 4,
              padding: '8px 16px',
            }}
          >
            {action.label}
          </a>
        ) : (
          <Link
            href={action.href}
            style={{
              marginTop: 4,
              fontSize: 13,
              fontWeight: 600,
              color: 'var(--accent)',
              textDecoration: 'none',
              border: '1px solid var(--accent)',
              borderRadius: 4,
              padding: '8px 16px',
            }}
          >
            {action.label}
          </Link>
        ))}
    </div>
  );
}
