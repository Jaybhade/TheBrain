import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { formatEnvError } from './env.js';

describe('formatEnvError', () => {
  it('lists every missing/invalid var, one per line, with a fix hint', () => {
    const schema = z.object({
      DATABASE_URL: z.string().url(),
      JWT_ACCESS_SECRET: z.string().min(8),
    });
    const result = schema.safeParse({ JWT_ACCESS_SECRET: 'short' });
    expect(result.success).toBe(false);
    if (result.success) return;

    const out = formatEnvError(result.error);
    // Every offending var is named on its own bullet line.
    expect(out).toContain('• DATABASE_URL:');
    expect(out).toContain('• JWT_ACCESS_SECRET:');
    expect(out).toContain('Invalid environment configuration');
    expect(out).toContain('.env.example');
    // One line per issue (header + 2 vars + blank + hint).
    expect(out.split('\n').filter((l) => l.trim().startsWith('•'))).toHaveLength(2);
  });
});
