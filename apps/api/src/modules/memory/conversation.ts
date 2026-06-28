import type { ConversationTurn } from '@thebrain/types';

/**
 * Multi-turn context trimming for Recall (#55). Conversation history is sent so
 * the LLM can resolve follow-up questions ("and the second one?"), but it is
 * context ONLY — it never becomes a citation and never drives retrieval. To keep
 * prompts bounded we keep just the most recent turns within a token budget.
 */

/** Keep at most the last N turns of prior conversation. */
export const MAX_HISTORY_TURNS = 5;

/**
 * Char-based proxy for a token budget. We avoid a real tokenizer dependency and
 * approximate ~4 chars/token, so ~6000 chars ≈ ~1.5k tokens of history context.
 */
export const HISTORY_CHAR_BUDGET = 6000;

/**
 * Return the MOST RECENT conversation turns to send as context, trimmed to fit:
 *  1. keep at most the last `maxTurns` turns, then
 *  2. while the total `content` length exceeds `charBudget`, drop from the
 *     OLDEST end (never splitting a turn).
 *
 * Pure and deterministic. Returns `[]` for undefined/empty input.
 */
export function trimConversationHistory(
  turns: ConversationTurn[] | undefined,
  maxTurns = MAX_HISTORY_TURNS,
  charBudget = HISTORY_CHAR_BUDGET,
): ConversationTurn[] {
  if (!turns || turns.length === 0) return [];

  // Most recent `maxTurns` turns (preserve chronological order).
  const recent = turns.slice(Math.max(0, turns.length - maxTurns));

  // Walk from the NEWEST backwards, accepting whole turns until the next one
  // would exceed the char budget — i.e. drop from the oldest end, never
  // splitting a turn. `firstKept` is the index of the oldest turn that fits.
  let total = 0;
  let firstKept = recent.length;
  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i];
    if (!turn) continue;
    if (total + turn.content.length > charBudget) break;
    total += turn.content.length;
    firstKept = i;
  }

  return recent.slice(firstKept);
}

/**
 * Render trimmed history as a transcript block to PREPEND to the user content of
 * a recall prompt (#55). Returns `''` for empty history. The wording makes clear
 * this is context only: the model must answer the NEW question and still ground
 * ONLY in the provided memories — citations never come from this block (§ 13.5).
 */
export function formatHistoryBlock(history: ConversationTurn[] | undefined): string {
  if (!history || history.length === 0) return '';
  const transcript = history
    .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`)
    .join('\n');
  return (
    'Prior conversation (for context only — answer the NEW question, still grounding ' +
    'ONLY in the memories below):\n' +
    transcript +
    '\n\n'
  );
}
