import { OpenAiLlmProvider } from './openai.provider.js';

/** Default local Ollama OpenAI-compatible base URL (the daemon's `/v1` shim). */
export const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434/v1';

/** Default local model — a very tiny, fast SLM for offline dev (see CLAUDE.md). */
export const DEFAULT_OLLAMA_MODEL = 'qwen2.5:1.5b';

/**
 * Local Ollama recall/encoder provider for offline development. Ollama exposes
 * an OpenAI-compatible `/v1/chat/completions` endpoint, so this reuses
 * {@link OpenAiLlmProvider}'s exact wire format (grounding prompts, JSON
 * `response_format`, citation-id intersection) and only repoints the base URL at
 * the local daemon. Selected via `LLM_PROVIDER=ollama`; never inferred.
 *
 * Crucially `isThirdParty = false`: Ollama runs ON-BOX, so nothing leaves the
 * machine and the privacy fence (§2.2) may route private memories through it,
 * exactly like the in-process fake. This holds ONLY while the base URL points at
 * a local daemon — pointing `OLLAMA_BASE_URL` at a remote host would send
 * private memory text off-box and violate the fence, so don't.
 */
export class OllamaLlmProvider extends OpenAiLlmProvider {
  constructor(baseUrl: string = DEFAULT_OLLAMA_BASE_URL, model: string = DEFAULT_OLLAMA_MODEL) {
    // Ollama ignores the API key, but the OpenAI-compatible client always sends a
    // Bearer header; a non-empty placeholder keeps that header well-formed.
    super('ollama-local', model, { baseUrl, isThirdParty: false });
  }
}
