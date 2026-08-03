import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { envBoolean } from './env.js';

/**
 * #325 — `LANGFUSE_ALLOW_REMOTE_PAYLOADS` was `z.coerce.boolean()`, i.e.
 * `Boolean(value)`. Because an env var is ALWAYS a string, every non-empty value
 * is truthy: `=false`, `=0` and `=no` all evaluated to **true**.
 *
 * That inverts the operator's intent on a §2.2 security gate — writing
 * `LANGFUSE_ALLOW_REMOTE_PAYLOADS=false` to keep memory text on-box would have
 * started shipping prompts and completions to a remote Langfuse.
 */

describe('envBoolean', () => {
  const schema = envBoolean.default(false);

  it('reads the falsey spellings as FALSE — the whole point of the fix', () => {
    // Under `z.coerce.boolean()` every one of these was `true`.
    for (const raw of ['false', '0', 'no', 'off', '']) {
      expect(schema.parse(raw), `"${raw}" must be false`).toBe(false);
    }
  });

  it('reads the truthy spellings as TRUE', () => {
    for (const raw of ['true', '1', 'yes', 'on']) {
      expect(schema.parse(raw), `"${raw}" must be true`).toBe(true);
    }
  });

  it('is case- and whitespace-insensitive', () => {
    expect(schema.parse('  FALSE ')).toBe(false);
    expect(schema.parse('True')).toBe(true);
  });

  it('defaults to false when the variable is absent', () => {
    expect(schema.parse(undefined)).toBe(false);
  });

  it('rejects an unrecognised value rather than guessing', () => {
    // Failing closed at boot beats a security gate whose state nobody can predict.
    for (const raw of ['maybe', 'FALSE!', 'y', '2']) {
      expect(() => schema.parse(raw), `"${raw}" must throw`).toThrow();
    }
  });

  it('names the accepted spellings in the error, so the fix is obvious', () => {
    const result = z.object({ FLAG: envBoolean }).safeParse({ FLAG: 'maybe' });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain('true');
      expect(result.error.issues[0]?.message).toContain('maybe');
    }
  });
});
