'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { statusBadge } from '@/lib/health';
import { ErrorBanner } from '@/components/error-banner';
import { toUserMessage } from '@/lib/errors';

type HealthData = {
  services: Record<string, { status: string }>;
};

type StatsData = {
  userCount: number;
  memoryCount: number;
  memoriesByTier: Record<string, number>;
};

const NATS_URL = process.env.NEXT_PUBLIC_NATS_URL ?? 'http://localhost:8222';

// Display metadata per known service. `dashboardUrl` is optional — services
// without an operator dashboard (e.g. the pg-boss queue) simply omit the link.
// Unknown services still render (see iteration below) using their raw key.
const SERVICE_META: Record<string, { label: string; description: string; dashboardUrl?: string }> = {
  postgres: {
    label: 'Postgres',
    description: 'Primary relational store — users, memories, refresh tokens.',
    dashboardUrl: 'http://localhost:5432',
  },
  queue: {
    label: 'Encode Queue',
    description: 'Durable pg-boss job queue (Postgres-backed) for the encode pipeline.',
  },
  redis: {
    label: 'Redis',
    description: 'Reserved — not in use this phase.',
    dashboardUrl: 'http://localhost:6379',
  },
  nats: {
    label: 'NATS',
    description: 'Reserved — not in use this phase.',
    dashboardUrl: NATS_URL,
  },
};

// Preferred display order; any service returned by the API but not listed here
// is appended so future services appear automatically (#57).
const PREFERRED_ORDER = ['postgres', 'queue', 'redis', 'nats'];

function tierColor(tier: string): string {
  if (tier === 'hot') return 'var(--accent)';
  if (tier === 'warm') return 'var(--live)';
  return 'var(--muted)'; // cool
}

export default function OpsPage() {
  const { token, initializing } = useAuth();
  const router = useRouter();
  const [health, setHealth] = useState<HealthData | null>(null);
  const [stats, setStats] = useState<StatsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Bumped by the error banner's "Try again" to re-run the load effect.
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (initializing) return;
    if (!token) {
      router.replace('/login');
      return;
    }

    let cancelled = false;

    async function fetchData() {
      if (!token) return;
      setLoading(true);
      setError(null);
      try {
        const [healthData, statsData] = await Promise.all([
          api.getAdminHealth(token),
          api.getAdminStats(token),
        ]);
        if (!cancelled) {
          setHealth(healthData);
          setStats(statsData);
        }
      } catch (err) {
        // Never leak raw JSON / a stack trace — always a friendly message.
        if (!cancelled) setError(toUserMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void fetchData();
    return () => { cancelled = true; };
  }, [token, initializing, router, reloadKey]);

  const retry = useCallback(() => setReloadKey(k => k + 1), []);

  if (initializing || !token) return null;

  // Iterate over every service the API returns (postgres, queue, redis, nats,
  // and any future addition), ordered by PREFERRED_ORDER with unknowns last.
  const serviceKeys = Object.keys(health?.services ?? {});
  const serviceOrder = serviceKeys.length > 0
    ? [...serviceKeys].sort((a, b) => {
        const ia = PREFERRED_ORDER.indexOf(a);
        const ib = PREFERRED_ORDER.indexOf(b);
        return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
      })
    : PREFERRED_ORDER;

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: '48px 24px' }}>
      <p style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '.2em', marginBottom: 8 }}>
        MNEMO://OPS
      </p>
      <h1 style={{ fontSize: 36, lineHeight: 1, marginBottom: 8 }}>Operations Console</h1>
      <p style={{ color: 'var(--muted)', marginBottom: 16 }}>
        Service health and live system statistics.
      </p>
      <Link
        href="/ops/users"
        style={{
          display: 'inline-block',
          marginBottom: 40,
          color: 'var(--accent)',
          fontSize: 14,
          textDecoration: 'none',
          border: '1px solid rgba(255,255,255,0.15)',
          borderRadius: 4,
          padding: '6px 14px',
        }}
      >
        Manage users →
      </Link>

      {error && (
        <div style={{ marginBottom: 32 }}>
          <ErrorBanner message={error} onRetry={retry} />
        </div>
      )}

      {/* Service Health */}
      <section style={{ marginBottom: 48 }}>
        <h2
          style={{
            fontSize: 11,
            color: 'var(--muted)',
            textTransform: 'uppercase',
            letterSpacing: '.15em',
            marginBottom: 16,
          }}
        >
          Service Health
        </h2>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
            gap: 16,
          }}
        >
          {serviceOrder.map((key) => {
            const meta = SERVICE_META[key];
            const svc = health?.services[key];
            const status = svc?.status ?? (loading ? '…' : 'unknown');
            const badge = statusBadge(status);
            return (
              <div
                key={key}
                style={{
                  background: 'var(--panel)',
                  border: '1px solid rgba(133,149,163,0.2)',
                  borderRadius: 8,
                  padding: '20px 20px 16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      background: loading ? 'var(--muted)' : badge.color,
                      flexShrink: 0,
                    }}
                  />
                  <span style={{ fontWeight: 600, fontSize: 15 }}>{meta?.label ?? key}</span>
                </div>
                <p style={{ color: 'var(--muted)', fontSize: 12, margin: 0 }}>
                  {meta?.description ?? ''}
                </p>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 }}>
                  <span
                    style={{
                      fontSize: 11,
                      color: loading ? 'var(--muted)' : badge.color,
                      textTransform: 'uppercase',
                      letterSpacing: '.1em',
                    }}
                  >
                    {loading ? 'checking…' : badge.label}
                  </span>
                  {meta?.dashboardUrl && (
                    <a
                      href={meta.dashboardUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        fontSize: 11,
                        color: 'var(--muted)',
                        textDecoration: 'none',
                        border: '1px solid rgba(133,149,163,0.3)',
                        borderRadius: 3,
                        padding: '2px 8px',
                      }}
                    >
                      Dashboard →
                    </a>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Stats */}
      <section>
        <h2
          style={{
            fontSize: 11,
            color: 'var(--muted)',
            textTransform: 'uppercase',
            letterSpacing: '.15em',
            marginBottom: 16,
          }}
        >
          Live Statistics
        </h2>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 16, marginBottom: 24 }}>
          <StatCard
            label="Total Users"
            value={loading ? '…' : String(stats?.userCount ?? 0)}
          />
          <StatCard
            label="Total Memories"
            value={loading ? '…' : String(stats?.memoryCount ?? 0)}
          />
        </div>

        {/* Tier breakdown */}
        <div
          style={{
            background: 'var(--panel)',
            border: '1px solid rgba(133,149,163,0.2)',
            borderRadius: 8,
            padding: '20px 24px',
          }}
        >
          <p style={{ fontSize: 12, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.1em', marginBottom: 16 }}>
            Memories by Tier
          </p>
          {loading ? (
            <p style={{ color: 'var(--muted)', fontSize: 14 }}>Loading…</p>
          ) : (
            <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
              {['hot', 'warm', 'cool'].map((tier) => (
                <div key={tier} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span style={{ fontSize: 11, color: tierColor(tier), textTransform: 'uppercase', letterSpacing: '.12em' }}>
                    {tier}
                  </span>
                  <span style={{ fontSize: 28, fontWeight: 700, color: tierColor(tier) }}>
                    {stats?.memoriesByTier[tier] ?? 0}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </main>
  );
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <div
      style={{
        background: 'var(--panel)',
        border: '1px solid rgba(133,149,163,0.2)',
        borderRadius: 8,
        padding: '20px 24px',
      }}
    >
      <p style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.1em', marginBottom: 8 }}>
        {label}
      </p>
      <p style={{ fontSize: 32, fontWeight: 700 }}>{value}</p>
    </div>
  );
}
