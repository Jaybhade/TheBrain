import type { AskResponse, ConversationTurn } from '@thebrain/types';

/**
 * Pure helpers for the in-session ask history (#54). The React provider owns the
 * impure bits (id/timestamp generation, useState); the list arithmetic lives here
 * so it stays unit-testable without a DOM (admin has no jsdom).
 */

/** One question/answer pair recorded in the session history. */
export type AskHistoryEntry = {
  id: string;
  question: string;
  answer: string;
  citationCount: number;
  /** Epoch millis when the answer landed. */
  timestamp: number;
};

/** Most-history is capped so a long session can't grow memory unbounded. */
export const ASK_HISTORY_CAP = 50;

/**
 * Append an entry to the END of the list (most recent last). If the result would
 * exceed `cap`, drop from the FRONT (oldest) so length never exceeds `cap`.
 * Pure — returns a new array.
 */
export function appendHistory(
  list: AskHistoryEntry[],
  entry: AskHistoryEntry,
  cap = ASK_HISTORY_CAP,
): AskHistoryEntry[] {
  const next = [...list, entry];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * Build a history entry from a question + AskResponse. `id`/`timestamp` are
 * injected so the pure layer stays free of crypto/Date.
 */
export function makeEntry(
  question: string,
  response: AskResponse,
  id: string,
  timestamp: number,
): AskHistoryEntry {
  return {
    id,
    question,
    answer: response.answer,
    citationCount: response.citations.length,
    timestamp,
  };
}

/**
 * Multi-turn ask (#55): convert recent session history into LLM conversation
 * turns to send with the next follow-up. Each entry becomes TWO turns — the
 * user's question then the assistant's answer — in chronological order. Only the
 * last `maxEntries` entries are sent; the server trims again to its own budget.
 * Pure so it stays unit-testable without a DOM.
 */
export function historyToTurns(
  entries: AskHistoryEntry[],
  maxEntries = 5,
): ConversationTurn[] {
  const recent = maxEntries >= 0 ? entries.slice(Math.max(0, entries.length - maxEntries)) : [];
  return recent.flatMap((e): ConversationTurn[] => [
    { role: 'user', content: e.question },
    { role: 'assistant', content: e.answer },
  ]);
}
