import { describe, expect, it } from 'vitest';
import { FakeLlmProvider, OpenAiLlmProvider } from '../../modules/memory/llm/index.js';
import {
  INGEST_CLASS,
  MODEL_CLASS_CONFIG,
  resolve,
  resolveIngest,
  router,
} from './index.js';

/**
 * AC2 (#108) — the §12 "cardinal sin" guard (ADR-0002): the INGEST (encoder)
 * path can ONLY ever use the `fast` class. The encoder runs on every capture, so
 * a strong model there is a 10× cost blowout. {@link resolveIngest} hard-wires
 * the class as a `const` and takes NO class argument, so an ingest caller
 * structurally cannot ask for `strong` — proven here at the type level AND at
 * runtime. Hermetic: resolution is driven by an explicit `keys` arg (no network).
 */
describe('ingest fast-only guard (§12 cardinal sin, #108)', () => {
  const BOTH_KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-oai-test' };
  const NO_KEYS = {} as const;

  it('pins INGEST_CLASS to fast — the single named ingest class', () => {
    expect(INGEST_CLASS).toBe('fast');
  });

  it('resolveIngest() resolves to the fast class/model, never strong', () => {
    const resolved = resolveIngest(BOTH_KEYS);
    // It resolves the FAST class — the cheap model — and nothing else.
    expect(resolved.class).toBe('fast');
    expect(resolved.vendor).toBe('openai');
    expect(resolved.model).toBe(MODEL_CLASS_CONFIG.fast.model.model);
    expect(resolved.provider).toBeInstanceOf(OpenAiLlmProvider);

    // The cardinal sin: ingest must NEVER land on the strong model.
    expect(resolved.class).not.toBe('strong');
    expect(resolved.model).not.toBe(MODEL_CLASS_CONFIG.strong.model.model);
  });

  it('matches resolve("fast", …) exactly — ingest is the fast class, by construction', () => {
    const ingest = resolveIngest(BOTH_KEYS);
    const fast = resolve('fast', BOTH_KEYS);
    expect(ingest.class).toBe(fast.class);
    expect(ingest.vendor).toBe(fast.vendor);
    expect(ingest.model).toBe(fast.model);
  });

  it('cannot be asked for strong — the resolver takes no class argument', () => {
    // Type-level lock: an ingest caller literally cannot name a class. If a class
    // param were ever (re)introduced, this stops compiling and type-check fails.
    // @ts-expect-error resolveIngest() takes no class argument — strong is unreachable.
    const resolved = resolveIngest('strong');
    // The bogus positional arg is read as `keys` (a string with no vendor key),
    // so resolution still lands on the FAST class — never strong.
    expect(resolved.class).toBe('fast');
    expect(resolved.class).not.toBe('strong');
  });

  it('falls back to the offline fake with no key (CI stays offline)', () => {
    const resolved = resolveIngest(NO_KEYS);
    expect(resolved.vendor).toBe('fake');
    expect(resolved.provider).toBeInstanceOf(FakeLlmProvider);
  });

  it('is exposed on the router public surface', () => {
    expect(router.resolveIngest).toBe(resolveIngest);
  });

  it('the #96 type-classifier stage runs on the fast class — never strong', () => {
    // AC3 (#96): the encoder's classify stage uses `resolveIngest().provider`
    // (see classifyForEncode / classifyType in encode-queue.ts). Prove that the
    // provider the classifier calls is resolved from the FAST class even when a
    // strong-capable key is present, so classification never reaches a strong
    // model — the same §12 cardinal-sin guarantee as summarize/extract.
    const resolved = resolveIngest(BOTH_KEYS);
    expect(resolved.class).toBe('fast');
    expect(resolved.class).not.toBe('strong');
    expect(resolved.model).not.toBe(MODEL_CLASS_CONFIG.strong.model.model);
    // The resolved provider is the real thing the classify stage will call.
    expect(typeof resolved.provider.classifyType).toBe('function');
  });
});
