import { computeHeat } from '@thebrain/core';
import type { Memory } from '@thebrain/types';

/**
 * Recall is a rewrite (§05.8, ADR-0007) — read-path node ⑧, fired ASYNC after the
 * answer ships (off the latency budget). Human memory is reconstructive: recalling
 * something changes it. Every successful recall is a small write:
 *
 *   1. re-warm each cited memory — bump `access_count`, refresh `last_accessed_at`,
 *      recompute `heat` and snap it toward HOT (the #131 on-access path);
 *   2. optionally, when the recall situates the memory in NEW context, lightly
 *      refine its `summary` (bump `version`, append `provenance.history`) and
 *      re-embed — re-entering the SAME idempotent write path a capture uses.
 *
 * A recall that adds no context only re-warms. The rewrite NEVER blocks the
 * response — the caller fires it fire-and-forget after returning the answer.
 *
 * All side effects go through injected {@link RecallRewriteDeps}, so this node is
 * pure orchestration: unit-testable offline, and the service wires the real
 * repository + LLM + embedder (privacy-fenced) behind the deps.
 */

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'with', 'at', 'in', 'on', 'of', 'to', 'for',
  'from', 'by', 'about', 'what', 'who', 'where', 'when', 'why', 'how', 'did', 'do',
  'does', 'is', 'was', 'were', 'are', 'be', 'my', 'me', 'i', 'we', 'they', 'he',
  'she', 'it', 'this', 'that', 'should', 'would', 'can', 'could', 'have', 'has', 'had',
]);

/** Content tokens: lowercase alphanumeric runs ≥3 chars, stopwords removed, deduped. */
function contentTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length >= 3 && !STOPWORDS.has(raw)) out.add(raw);
  }
  return out;
}

/**
 * Does this recall situate the memory in NEW context — i.e. does the query carry a
 * content word the stored summary does not already have? A deterministic,
 * network-free stand-in for the pseudocode's `ctx.adds_context(m)`: if the recall
 * introduces nothing new, there is nothing to fold in and the summary is left
 * alone (re-warm only).
 */
export function addsContext(summary: string | null, query: string): boolean {
  const have = contentTokens(summary ?? '');
  for (const token of contentTokens(query)) {
    if (!have.has(token)) return true;
  }
  return false;
}

/**
 * The heat a memory re-warms to on recall: {@link computeHeat} as if JUST accessed
 * (`lastAccessedMsAgo: 0`) with one more access (`accessCount + 1`). Mirrors the
 * §06.3 on-access re-warm the recorded UPDATE persists (recall then forces HOT).
 */
export function rewarmedHeat(memory: Pick<Memory, 'type' | 'accessCount' | 'salience'>): number {
  return computeHeat({
    type: memory.type,
    lastAccessedMsAgo: 0,
    accessCount: memory.accessCount + 1,
    salience: memory.salience,
  });
}

/** The write-path side effects a recall rewrite performs, injected for testability. */
export interface RecallRewriteDeps {
  /** Re-warm one memory to `heat` (the #131 on-access UPDATE — bump + stamp + HOT). */
  rewarm(userId: string, id: string, heat: number): Promise<unknown>;
  /**
   * Refine a memory's summary by folding in the recall context. Returns the new
   * summary (or the original, unchanged, when it declines — e.g. the privacy
   * fence blocks a third-party rewrite of a private memory).
   */
  refine(memory: Memory, query: string): Promise<string>;
  /** Persist a refined summary with a version bump + provenance entry (cause 'recall'). */
  persistSummary(id: string, summary: string, cause: string): Promise<void>;
  /** Re-embed the refined summary so the vector/FTS indexes track the rewrite. */
  reEmbed(memory: Memory, summary: string): Promise<void>;
}

/** What the rewrite touched: ids re-warmed, and ids whose summary was refined. */
export interface RecallRewriteResult {
  rewarmed: string[];
  refined: string[];
}

/** Inputs to {@link applyRecallRewrite}: the owner, the recall query, the cited memories. */
export interface RecallRewriteInput {
  userId: string;
  query: string;
  cited: Memory[];
}

/**
 * Apply the §05.8 recall rewrite over the cited memories. Re-warms every one; for
 * those the recall {@link addsContext} to, refines the summary and — only if it
 * actually CHANGED — persists it with a `'recall'` provenance cause and re-embeds.
 * Returns which memories were re-warmed and which were refined. Resolves after all
 * side effects; the caller decides whether to await it (recall fires it async).
 */
export async function applyRecallRewrite(
  deps: RecallRewriteDeps,
  input: RecallRewriteInput,
): Promise<RecallRewriteResult> {
  const rewarmed: string[] = [];
  const refined: string[] = [];

  for (const memory of input.cited) {
    // 1) Always re-warm: bump access + recompute heat toward HOT (§06.3).
    await deps.rewarm(input.userId, memory.id, rewarmedHeat(memory));
    rewarmed.push(memory.id);

    // 2) Optional light rewrite when the recall adds context.
    if (!addsContext(memory.summary, input.query)) continue;
    const next = await deps.refine(memory, input.query);
    if (!next || !next.trim() || next === memory.summary) continue; // fenced / no-op → skip

    await deps.persistSummary(memory.id, next, 'recall');
    await deps.reEmbed(memory, next);
    refined.push(memory.id);
  }

  return { rewarmed, refined };
}
