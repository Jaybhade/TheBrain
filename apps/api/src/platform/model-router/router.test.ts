import { afterEach, describe, expect, it } from 'vitest';
import {
  ClaudeProvider,
  FakeLlmProvider,
  OllamaLlmProvider,
  OpenAiLlmProvider,
} from '../../modules/memory/llm/index.js';
import { MODEL_CLASS_CONFIG, complete, resolve, router } from './index.js';
import { getModelCostStats, __resetModelCost } from './cost.js';

/**
 * Hermetic, network-free tests for the model router CORE (#105, ADR-0002). They
 * assert CLASS→MODEL resolution over the existing LLM seam: `fast` resolves to
 * the configured cheap model, `strong` to the strong model, and with NO API key
 * BOTH resolve to the deterministic FAKE provider (offline CI). Resolution is
 * driven by an explicit `keys` arg so the suite never touches global env or the
 * network. NO budget/cost code is exercised — that is #106/#107/#108.
 */
describe('model router core', () => {
  // A key set with both vendors present (real-path resolution).
  const BOTH_KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-oai-test' };
  // No keys → every class must fall back to the fake (offline).
  const NO_KEYS = {} as const;

  describe('AC1: class → cheap/strong model resolution', () => {
    it("resolves 'fast' to the configured cheap model via the existing seam", () => {
      const resolved = resolve('fast', BOTH_KEYS);
      // fast → gpt-4o-mini on the OpenAI seam (the cheap class).
      expect(resolved.vendor).toBe('openai');
      expect(resolved.model).toBe('gpt-4o-mini');
      expect(resolved.model).toBe(MODEL_CLASS_CONFIG.fast.model.model);
      expect(resolved.provider).toBeInstanceOf(OpenAiLlmProvider);
    });

    it("resolves 'strong' to the configured strong model via the existing seam", () => {
      const resolved = resolve('strong', BOTH_KEYS);
      // strong → a sonnet-class Claude model (the capable class).
      expect(resolved.vendor).toBe('claude');
      expect(resolved.model).toBe('claude-sonnet-4-5');
      expect(resolved.model).toBe(MODEL_CLASS_CONFIG.strong.model.model);
      expect(resolved.provider).toBeInstanceOf(ClaudeProvider);
    });

    it('falls back along the chain when the primary vendor key is absent', () => {
      // fast's primary is OpenAI; with only an Anthropic key it must fall back to
      // the configured Claude Haiku rung — still a class resolution, no call-site change.
      const resolved = resolve('fast', { ANTHROPIC_API_KEY: 'sk-ant-test' });
      expect(resolved.vendor).toBe('claude');
      expect(resolved.model).toBe(MODEL_CLASS_CONFIG.fast.fallback[0]!.model);
      expect(resolved.provider).toBeInstanceOf(ClaudeProvider);
    });
  });

  describe('AC1 + AC2: both classes fall back to the FAKE provider with no key', () => {
    it("resolves 'fast' to the fake provider when no API key is set", () => {
      const resolved = resolve('fast', NO_KEYS);
      expect(resolved.vendor).toBe('fake');
      expect(resolved.provider).toBeInstanceOf(FakeLlmProvider);
    });

    it("resolves 'strong' to the fake provider when no API key is set", () => {
      const resolved = resolve('strong', NO_KEYS);
      expect(resolved.vendor).toBe('fake');
      expect(resolved.provider).toBeInstanceOf(FakeLlmProvider);
    });
  });

  describe('local-dev override: LLM_PROVIDER=ollama routes EVERY class on-box', () => {
    // Real vendor keys are present, yet the ollama override must win for BOTH
    // classes — offline dev never reaches a cloud vendor (mirrors the fake path).
    const OLLAMA_KEYS = { ...BOTH_KEYS, LLM_PROVIDER: 'ollama' as const, OLLAMA_LLM_MODEL: 'gemma3:1b' };

    it("routes 'fast' (ingest) to a local Ollama model despite real keys", () => {
      const resolved = resolve('fast', OLLAMA_KEYS);
      expect(resolved.vendor).toBe('ollama');
      expect(resolved.model).toBe('gemma3:1b');
      expect(resolved.provider).toBeInstanceOf(OllamaLlmProvider);
    });

    it("routes 'strong' (recall) to a local Ollama model despite real keys", () => {
      const resolved = resolve('strong', OLLAMA_KEYS);
      expect(resolved.vendor).toBe('ollama');
      expect(resolved.provider).toBeInstanceOf(OllamaLlmProvider);
    });

    it('the local Ollama provider is on-box (isThirdParty=false) — fence may use it', () => {
      // §2.2: private memories may only reach a NON-third-party provider. Ollama
      // is local, so the fence must see isThirdParty=false.
      const resolved = resolve('fast', OLLAMA_KEYS);
      expect(resolved.provider.isThirdParty).toBe(false);
    });
  });

  describe('hot-swap: changing the config map changes resolution with NO call-site change', () => {
    it('a one-field model swap is reflected by resolve() without touching the caller', () => {
      // Snapshot the live config, mutate the model id (simulating a config edit),
      // assert resolution follows, then restore so the suite stays order-independent.
      const original = MODEL_CLASS_CONFIG.strong.model.model;
      try {
        // The map is the single source of truth — a model swap is a one-line edit here.
        (MODEL_CLASS_CONFIG.strong.model as { model: string }).model = 'claude-opus-4-1';
        const resolved = resolve('strong', BOTH_KEYS);
        // Same call site (`resolve('strong', ...)`), new model — proves hot-swap.
        expect(resolved.model).toBe('claude-opus-4-1');
      } finally {
        (MODEL_CLASS_CONFIG.strong.model as { model: string }).model = original;
      }
      // Restored for any later assertion.
      expect(MODEL_CLASS_CONFIG.strong.model.model).toBe(original);
    });
  });

  describe('complete() pass-through delegates to the resolved provider', () => {
    it('routes a fast completion through the fake provider with no keys', async () => {
      // Pass NO_KEYS explicitly so resolution is deterministic regardless of what
      // keys happen to be in ambient env (another suite could set ANTHROPIC_API_KEY
      // / OPENAI_API_KEY — the router keys off raw key presence, so without this
      // injection complete() could resolve to a real provider and this fake-seam
      // assertion would flake). With no keys it uses the fake: a grounded answer
      // citing exactly the provided context ids (§13.5).
      const out = await complete(
        {
          class: 'fast',
          query: 'what did I note?',
          contexts: [{ id: 'm1', text: 'Priya is allergic to peanuts' }],
        },
        NO_KEYS,
      );
      expect(out.usedIds).toEqual(['m1']);
      expect(out.answer).toContain('Priya is allergic to peanuts');
    });
  });

  describe('AC2 (#107): a routed fake-provider call records a per-call cost', () => {
    afterEach(() => {
      __resetModelCost();
    });

    it('records a cost for a fake-provider complete() call (offline)', async () => {
      __resetModelCost();
      expect(getModelCostStats().count).toBe(0);
      await complete(
        {
          class: 'fast',
          query: 'what did I note?',
          contexts: [{ id: 'm1', text: 'Priya is allergic to peanuts' }],
        },
        NO_KEYS,
      );
      const stats = getModelCostStats();
      // A cost sample was recorded against the requested class; the fake is free,
      // so totalUsd is a defined floor (>= 0), not necessarily positive.
      expect(stats.count).toBe(1);
      expect(stats.perClass.fast.count).toBe(1);
      expect(stats.totalUsd).toBeGreaterThanOrEqual(0);
    });

    it('records cost even when userId is unset (telemetry is not gated on a user)', async () => {
      __resetModelCost();
      // No userId → budget is skipped, but AC1 still requires a logged cost.
      await complete(
        { class: 'strong', query: 'q', contexts: [{ id: 'm9', text: 'note' }] },
        NO_KEYS,
      );
      const stats = getModelCostStats();
      expect(stats.count).toBe(1);
      expect(stats.perClass.strong.count).toBe(1);
    });
  });

  it('exposes router.resolve and router.complete as the public surface', () => {
    expect(router.resolve).toBe(resolve);
    expect(router.complete).toBe(complete);
  });

  it('carries max_budget as inert config data only (no enforcement in this ticket)', () => {
    // Present as DATA per ADR-0002; enforcement is #106/#107. We only assert the
    // field exists and is a number — nothing reads/enforces it here.
    expect(typeof MODEL_CLASS_CONFIG.fast.max_budget).toBe('number');
    expect(typeof MODEL_CLASS_CONFIG.strong.max_budget).toBe('number');
  });
});
