import type { Notification } from '@thebrain/types';
import { getLlmProvider } from '../llm/index.js';
import { memoryRepository } from '../memory.repository.js';
import { notificationsRepository } from '../../notifications/notifications.repository.js';
import { enqueueDigest } from '../../notifications/digest-queue.js';
import { logger } from '../../../shared/logger.js';
import {
  type InsightKind,
  type InsightScore,
  insightDeliveryKey,
  insightHash,
  scoreEmotionalPattern,
  scoreNeglectedIntent,
  scoreRecurringTheme,
  survives,
} from './insight-mining.js';

/**
 * J6 insight-mining job (§08.8, ADR-0008) — the orchestration around the pure
 * {@link survives} gate. Three bounded miners (recurring themes, neglected
 * prospective intents, emotional patterns) each emit candidates; J6 scores
 * `usefulness − cost`, drops the ones below the (sensitivity-adjusted) bar, and
 * turns survivors into idempotent `trigger='insight'` notification rows routed to
 * the DIGEST sink only — the sole source of PROACTIVE (non-reminder) surfaces, and
 * the direct enabler of the Phase-1 "proactive recall fires usefully" exit
 * criterion (§13.2).
 *
 * Until triage #115 gates proactive push, EVERY survivor is digest-classed (never
 * a cold interrupt); the sensitive class (emotional) is digest-only permanently.
 * Idempotent via `delivery_key = insight:<hash>:<night>` (claim = INSERT ON
 * CONFLICT DO NOTHING) so a re-run never double-pings. Side effects injected for
 * offline unit tests; production wires the repository + fast LLM (fake-by-default).
 */

/** The miner lookback window (§08.8 "over a lookback window"): the last 7 days. */
export const J6_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/** A tag/entity must recur at least this many times over the window to be a theme. */
export const THEME_MIN_COUNT = 3;

/** An emotional topic must cluster at least this many times to be a pattern. */
export const EMOTIONAL_MIN_COUNT = 3;

/** One mined candidate, pre-scoring, from any of the three miners. */
export interface InsightCandidate {
  kind: InsightKind;
  /** Stable subject key for dedup/hash (a memory id for intents, a tag for clusters). */
  subjectKey: string;
  /** The memory this insight is anchored to (null for tag-cluster insights). */
  memoryId: string | null;
  /** Seed text the model phrases into the surfaced body. */
  seed: string;
  score: InsightScore;
}

/** Injected side effects — production wires the repository + LLM + digest sink. */
export interface J6Deps {
  loadNeglectedIntents(userId: string, now: Date): Promise<Array<{ memoryId: string; text: string; salience: number }>>;
  loadRecurringThemes(
    userId: string,
    sinceMs: number,
    minCount: number,
  ): Promise<Array<{ tag: string; count: number }>>;
  loadEmotionalClusters(
    userId: string,
    sinceMs: number,
    minCount: number,
  ): Promise<Array<{ tag: string; count: number; arousal: number }>>;
  /** Phrase the surfaced body (fast-model; fake-by-default → deterministic). */
  phrase(seed: string): Promise<string>;
  /** Claim the idempotent delivery key; null on conflict (already surfaced this night). */
  claimInsight(input: {
    userId: string;
    deliveryKey: string;
    title: string;
    body: string;
    memoryId: string | null;
    deliverAt: Date;
  }): Promise<Notification | null>;
  /** Route a surfaced insight to the digest sink (never a cold push). */
  routeToDigest(notification: Notification): void;
}

/** What one J6 run did, for the audit log + tests. */
export interface J6Result {
  candidates: number;
  surfaced: number;
  suppressed: number;
  duplicates: number;
}

/** Human-facing title per kind (the body is the model-phrased seed). */
const TITLE: Record<InsightKind, string> = {
  recurring_theme: 'A recurring theme',
  neglected_intent: 'A forgotten intention',
  emotional_pattern: 'An emotional pattern',
};

/**
 * Run J6 for one user-night. Mines the three candidate sets, scores each, and
 * surfaces only survivors as idempotent digest-classed insight notifications.
 * Deterministic given its injected deps (the model phrasing is fake-by-default).
 */
export async function runJ6Mining(
  deps: J6Deps,
  { userId, night, now }: { userId: string; night: string; now: Date },
): Promise<J6Result> {
  const sinceMs = now.getTime() - J6_LOOKBACK_MS;

  const [intents, themes, emotional] = await Promise.all([
    deps.loadNeglectedIntents(userId, now),
    deps.loadRecurringThemes(userId, sinceMs, THEME_MIN_COUNT),
    deps.loadEmotionalClusters(userId, sinceMs, EMOTIONAL_MIN_COUNT),
  ]);

  const candidates: InsightCandidate[] = [
    ...intents.map((i) => ({
      kind: 'neglected_intent' as const,
      subjectKey: i.memoryId,
      memoryId: i.memoryId,
      seed: i.text,
      score: scoreNeglectedIntent(i.salience),
    })),
    ...themes.map((t) => ({
      kind: 'recurring_theme' as const,
      subjectKey: t.tag,
      memoryId: null,
      seed: `You keep coming back to ${t.tag}`,
      score: scoreRecurringTheme(t.count),
    })),
    ...emotional.map((e) => ({
      kind: 'emotional_pattern' as const,
      subjectKey: e.tag,
      memoryId: null,
      seed: `A recurring feeling around ${e.tag}`,
      score: scoreEmotionalPattern(e.arousal),
    })),
  ];

  const result: J6Result = { candidates: candidates.length, surfaced: 0, suppressed: 0, duplicates: 0 };

  for (const candidate of candidates) {
    if (!survives(candidate.kind, candidate.score)) {
      result.suppressed += 1;
      continue;
    }
    const deliveryKey = insightDeliveryKey(insightHash(candidate.kind, candidate.subjectKey), night);
    const body = await deps.phrase(candidate.seed);
    const notification = await deps.claimInsight({
      userId,
      deliveryKey,
      title: TITLE[candidate.kind],
      body,
      memoryId: candidate.memoryId,
      deliverAt: now,
    });
    if (!notification) {
      // Conflict on the delivery key — already surfaced this night. No double-ping.
      result.duplicates += 1;
      continue;
    }
    // Digest-only: a proactive insight is NEVER a cold interrupt (§08.8). The
    // sensitive class (emotional) is digest-only permanently; the rest are
    // digest-only until triage #115 gates proactive push.
    deps.routeToDigest(notification);
    result.surfaced += 1;
  }

  logger.info({ userId, night, ...result }, 'J6 mined insights (usefulness − cost; digest-only survivors)');
  return result;
}

/**
 * Production J6 deps: the repository runs the three bounded miners + claims the
 * idempotent rows, the LLM phrases the body (fast intent, fake-by-default →
 * deterministic CI), and survivors go to the durable digest sink.
 */
export const productionJ6Deps: J6Deps = {
  loadNeglectedIntents: (userId, now) => memoryRepository.loadNeglectedIntents(userId, now),
  loadRecurringThemes: (userId, sinceMs, minCount) => memoryRepository.loadRecurringThemes(userId, sinceMs, minCount),
  loadEmotionalClusters: (userId, sinceMs, minCount) =>
    memoryRepository.loadEmotionalClusters(userId, sinceMs, minCount),
  phrase: async (seed) => {
    const phrased = await getLlmProvider().summarize(seed);
    return phrased.trim() || seed;
  },
  // A proactive insight is digest-only, never a cold interrupt (§08.8) — so it
  // persists as DIGEST class (#297).
  claimInsight: (input) =>
    notificationsRepository.claim({ ...input, trigger: 'insight', triageClass: 'DIGEST' }),
  routeToDigest: (notification) =>
    enqueueDigest({
      userId: notification.userId,
      // The digest sink only needs a stable per-notification singleton key; the row
      // id is unique, so a retried route collapses to one pending digest item.
      deliveryKey: `insight:${notification.id}`,
      notificationId: notification.id,
      trigger: 'insight',
      title: notification.title,
      body: notification.body,
      memoryId: notification.memoryId,
    }),
};

/** The harness entry point (#197 registry): run J6 for a user-night with production deps. */
export function runJ6(ctx: { userId: string; night: string; now: Date }): Promise<J6Result> {
  return runJ6Mining(productionJ6Deps, ctx);
}
