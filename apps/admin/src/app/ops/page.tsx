'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { statusBadge } from '@/lib/health';
import { ErrorBanner } from '@/components/error-banner';
import { ConfigPanel } from '@/components/config-panel';
import { FlagsPanel } from '@/components/flags-panel';
import { toUserMessage } from '@/lib/errors';

type HealthData = {
  services: Record<string, { status: string }>;
};

type OutcomeBreakdown = {
  delivered: number;
  dismissed: number;
  engaged: number;
  glad: number;
  notUseful: number;
  snoozed: number;
};

type ExitGateData = {
  pctWarmOrCooler: number;
  dismissalRate30d: number | null;
  dismissalByClass: Record<string, number | null>;
  outcomeBreakdown: OutcomeBreakdown;
  consolidationStreakNights: number;
  consolidationIncidents14d: number;
  insightsSurfacedLast7d: number;
  gladRatedLast7d: number;
  targets: {
    pctWarmOrCooler: number;
    dismissalRate30d: number;
    consolidationStreakNights: number;
    insightsSurfacedLast7d: number;
    hotRecallLatencyMs: number;
  };
  caveats: string[];
};

/** Triage classes that can be delivered (SILENT is dropped), in display order. */
const DELIVERABLE_CLASSES = ['INTERRUPT', 'TIMELY', 'DIGEST'] as const;

type StatsData = {
  userCount: number;
  memoryCount: number;
  memoriesByTier: Record<string, number>;
  recallLatency: { count: number; p50: number; p95: number; max: number };
  exitGate: ExitGateData;
};

const NATS_URL = process.env.NEXT_PUBLIC_NATS_URL ?? 'http://localhost:8222';
// Langfuse runs on 3002 (3000 = this admin app, 3001 = metabase). Overridable
// so a deployment that moves it does not have to patch this component.
const LANGFUSE_URL = process.env.NEXT_PUBLIC_LANGFUSE_URL ?? 'http://localhost:3002';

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
    description: 'Queue backing for Langfuse observability (#320); otherwise reserved.',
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
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 40 }}>
        <Link
          href="/ops/users"
          style={{
            display: 'inline-block',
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
        <Link
          href="/ops/audit"
          style={{
            display: 'inline-block',
            color: 'var(--accent)',
            fontSize: 14,
            textDecoration: 'none',
            border: '1px solid rgba(255,255,255,0.15)',
            borderRadius: 4,
            padding: '6px 14px',
          }}
        >
          Audit trail →
        </Link>
        {/* Langfuse (#320) is a SEPARATE self-hosted app on its own port, not a
            route in this Next app — so this is an external link, opened in a new
            tab so the operator does not lose the console. It stays visible even
            when Langfuse is down: the `langfuse` compose profile is opt-in, and a
            dead link that explains itself beats a silently missing entry point. */}
        <a
          href={LANGFUSE_URL}
          target="_blank"
          rel="noopener noreferrer"
          title="Self-hosted LLM tracing, cost and latency analytics (opt-in: pnpm langfuse:up)"
          style={{
            display: 'inline-block',
            color: 'var(--accent)',
            fontSize: 14,
            textDecoration: 'none',
            border: '1px solid rgba(255,255,255,0.15)',
            borderRadius: 4,
            padding: '6px 14px',
          }}
        >
          Observability ↗
        </a>
      </div>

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

        {/* Phase 1 exit gate (§13.2, #204) */}
        <div
          style={{
            background: 'var(--panel)',
            border: '1px solid rgba(133,149,163,0.2)',
            borderRadius: 8,
            padding: '20px 24px',
            marginTop: 24,
          }}
        >
          <p style={{ fontSize: 12, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.1em', marginBottom: 4 }}>
            Phase 1 Exit Gate
          </p>
          <p style={{ fontSize: 11, color: 'var(--muted)', marginTop: 0, marginBottom: 16 }}>
            §13.2 criteria that are machine-derivable from live data.
          </p>
          {loading || !stats ? (
            <p style={{ color: 'var(--muted)', fontSize: 14 }}>Loading…</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <GateRow
                label="Corpus demoted to WARM or cooler"
                value={`${stats.exitGate.pctWarmOrCooler}%`}
                target={`> ${stats.exitGate.targets.pctWarmOrCooler}%`}
                pass={stats.exitGate.pctWarmOrCooler > stats.exitGate.targets.pctWarmOrCooler}
              />
              <GateRow
                label="Notification dismissal rate (30d)"
                value={stats.exitGate.dismissalRate30d === null ? 'n/a' : `${stats.exitGate.dismissalRate30d}%`}
                target={`< ${stats.exitGate.targets.dismissalRate30d}%`}
                pass={
                  stats.exitGate.dismissalRate30d === null
                    ? null
                    : stats.exitGate.dismissalRate30d < stats.exitGate.targets.dismissalRate30d
                }
              />
              {/* §13.2 crit 3 has TWO clauses: "ran 14 nights" (the streak) AND
                  "zero data-loss incidents" (#309). Surface the incident count beside
                  the streak and fold "zero incidents" into the pass. The rich
                  per-night audit panel is #310. */}
              <GateRow
                label="Consolidation nights (consecutive)"
                value={
                  stats.exitGate.consolidationIncidents14d > 0
                    ? `${stats.exitGate.consolidationStreakNights} (${stats.exitGate.consolidationIncidents14d} incident${
                        stats.exitGate.consolidationIncidents14d === 1 ? '' : 's'
                      }, 14d)`
                    : String(stats.exitGate.consolidationStreakNights)
                }
                target={`≥ ${stats.exitGate.targets.consolidationStreakNights}, 0 incidents`}
                pass={
                  stats.exitGate.consolidationStreakNights >= stats.exitGate.targets.consolidationStreakNights &&
                  stats.exitGate.consolidationIncidents14d === 0
                }
              />
              <GateRow
                label="Proactive surfacings fired (7d)"
                value={String(stats.exitGate.insightsSurfacedLast7d)}
                target={`≥ ${stats.exitGate.targets.insightsSurfacedLast7d}`}
                pass={stats.exitGate.insightsSurfacedLast7d >= stats.exitGate.targets.insightsSurfacedLast7d}
              />
              {/* The DIRECT §13.2 "≥1 useful surfacing/week" signal (#299): rated
                  "glad it told me", not just fired. */}
              <GateRow
                label={'Rated “glad it told me” (7d)'}
                value={String(stats.exitGate.gladRatedLast7d)}
                target={`≥ ${stats.exitGate.targets.insightsSurfacedLast7d}`}
                pass={stats.exitGate.gladRatedLast7d >= stats.exitGate.targets.insightsSurfacedLast7d}
              />
              {/* §13.2 crit 2 (#308): HOT recall p95 — the sub-200ms half, now
                  MEASURED (was a caveat). `n/a` until at least one ask is sampled. */}
              <GateRow
                label="HOT recall latency (p95)"
                value={stats.recallLatency.count === 0 ? 'n/a' : `${stats.recallLatency.p95}ms`}
                target={`< ${stats.exitGate.targets.hotRecallLatencyMs}ms`}
                pass={stats.recallLatency.count === 0 ? null : stats.recallLatency.p95 < stats.exitGate.targets.hotRecallLatencyMs}
              />

              {/* Per-class dismissal breakdown (#298): find a single noisy class
                  before it drags the whole proactive layer past the <20% gate. */}
              <BreakdownBlock title="Dismissal rate by class (30d)">
                {DELIVERABLE_CLASSES.map((cls) => {
                  const rate = stats.exitGate.dismissalByClass[cls] ?? null;
                  return (
                    <BreakdownStat
                      key={cls}
                      label={cls}
                      value={rate === null ? 'n/a' : `${rate}%`}
                      warn={rate !== null && rate >= stats.exitGate.targets.dismissalRate30d}
                    />
                  );
                })}
              </BreakdownBlock>

              {/* Delivered-outcome split (#298/#300): snoozed is a "remind me
                  later" re-defer, shown DISTINCT from dismissed. */}
              <BreakdownBlock title="Delivered outcomes (30d)">
                <BreakdownStat label="delivered" value={String(stats.exitGate.outcomeBreakdown.delivered)} />
                <BreakdownStat label="dismissed" value={String(stats.exitGate.outcomeBreakdown.dismissed)} />
                <BreakdownStat label="snoozed" value={String(stats.exitGate.outcomeBreakdown.snoozed)} />
                <BreakdownStat label="engaged" value={String(stats.exitGate.outcomeBreakdown.engaged)} />
                <BreakdownStat label="glad" value={String(stats.exitGate.outcomeBreakdown.glad)} />
                <BreakdownStat label="not useful" value={String(stats.exitGate.outcomeBreakdown.notUseful)} />
              </BreakdownBlock>

              {stats.exitGate.caveats.length > 0 && (
                <ul style={{ margin: '8px 0 0', paddingLeft: 18, color: 'var(--muted)', fontSize: 11, lineHeight: 1.5 }}>
                  {stats.exitGate.caveats.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Runtime config (#254) — superadmin-only knobs; 403s render a note. */}
        <ConfigPanel token={token} />

        {/* Feature flags + A/B experiments (#264) — superadmin-only; 403s render a note. */}
        <FlagsPanel token={token} />
      </section>
    </main>
  );
}

/**
 * One §13.2 criterion row: label, live value, target, and a pass/fail/n-a chip.
 * `pass === null` means the metric is not yet measurable (e.g. no deliveries) —
 * shown as a neutral "n/a" chip rather than a misleading green or red.
 */
function GateRow({
  label,
  value,
  target,
  pass,
}: {
  label: string;
  value: string;
  target: string;
  pass: boolean | null;
}) {
  const chip =
    pass === null
      ? { text: 'n/a', color: 'var(--muted)' }
      : pass
        ? { text: 'pass', color: 'var(--live)' }
        : { text: 'fail', color: 'var(--accent)' };
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 14 }}>{label}</span>
        <span style={{ fontSize: 11, color: 'var(--muted)' }}>target {target}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span style={{ fontSize: 18, fontWeight: 700 }}>{value}</span>
        <span
          style={{
            fontSize: 11,
            textTransform: 'uppercase',
            letterSpacing: '.1em',
            color: chip.color,
            border: `1px solid ${chip.color}`,
            borderRadius: 3,
            padding: '2px 8px',
          }}
        >
          {chip.text}
        </span>
      </div>
    </div>
  );
}

/**
 * A labelled group of small stats under the gate rows — the per-class dismissal
 * split (#298) and the delivered-outcome breakdown (#298/#300). Diagnostic
 * context, not pass/fail criteria, so it renders values without a chip.
 */
function BreakdownBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
      <span style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.1em' }}>
        {title}
      </span>
      <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>{children}</div>
    </div>
  );
}

/** One value in a {@link BreakdownBlock}. `warn` tints it when it's over target. */
function BreakdownStat({ label, value, warn = false }: { label: string; value: string; warn?: boolean }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.08em' }}>
        {label}
      </span>
      <span style={{ fontSize: 18, fontWeight: 700, color: warn ? 'var(--accent)' : 'var(--ink)' }}>{value}</span>
    </div>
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
