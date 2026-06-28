import type { ConversationTurn } from '@thebrain/types';
import type { LlmProvider } from './provider.js';

/**
 * A deterministic, network-free Recall answerer. It composes a short grounded
 * answer from the supplied contexts and reports their ids as `usedIds` — so the
 * citation invariant (§ 13.5) holds offline too: every cited id is a real
 * retrieved memory. NOT a real LLM — answer quality is the Claude provider's
 * job. Used whenever no API key is set (or LLM_PROVIDER=fake).
 */
export class FakeLlmProvider implements LlmProvider {
  async answer(
    query: string,
    contexts: { id: string; text: string }[],
    // History (#55) is accepted for signature compatibility but deliberately
    // ignored: the fake stays deterministic so history-agnostic tests are stable.
    _history?: ConversationTurn[],
  ): Promise<{ answer: string; usedIds: string[] }> {
    if (contexts.length === 0) {
      return {
        answer: `I don't have a memory about "${query}".`,
        usedIds: [],
      };
    }
    // Ground the answer in the retrieved text, top context first.
    const snippets = contexts.map((c) => c.text.trim()).filter(Boolean);
    const lead = contexts.length === 1 ? 'Based on 1 memory' : `Based on ${contexts.length} memories`;
    return {
      answer: `${lead}: ${snippets.join(' ')}`,
      usedIds: contexts.map((c) => c.id),
    };
  }
}
