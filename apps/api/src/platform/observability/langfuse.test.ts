import { describe, expect, it, vi } from 'vitest';
import {
  type TracingConfig,
  getLangfuse,
  isTracingEnabled,
  payloadsAllowed,
  safePayload,
  safely,
} from './langfuse.js';

/**
 * #325 — the Langfuse privacy gating (#320 stage 2) had NO test coverage. A trace's
 * input/output are the prompt and the completion, i.e. MEMORY TEXT, so a
 * regression here duplicates memory content into another store — exactly what
 * invariant §2.2 forbids and failure mode M9 describes.
 *
 * Config is injected rather than mocked, matching `resolve(class, keys)` in the
 * model router: the suite never reads global env and never touches the network.
 */

const LOOPBACK: TracingConfig = {
  baseUrl: 'http://localhost:3002',
  allowRemotePayloads: false,
};
const REMOTE: TracingConfig = {
  baseUrl: 'https://cloud.langfuse.com',
  allowRemotePayloads: false,
};
const REMOTE_OPTED_IN: TracingConfig = {
  baseUrl: 'https://cloud.langfuse.com',
  allowRemotePayloads: true,
};

const MEMORY_TEXT = 'the therapist appointment is on Tuesday at 4pm';

describe('payloadsAllowed', () => {
  it('allows payloads on a loopback host (the self-hosted default)', () => {
    expect(payloadsAllowed(LOOPBACK)).toBe(true);
    expect(payloadsAllowed({ ...LOOPBACK, baseUrl: 'http://127.0.0.1:3002' })).toBe(true);
    expect(payloadsAllowed({ ...LOOPBACK, baseUrl: 'http://[::1]:3002' })).toBe(true);
  });

  it('refuses payloads on a non-loopback host with no explicit opt-in', () => {
    expect(payloadsAllowed(REMOTE)).toBe(false);
  });

  it('allows payloads on a remote host ONLY with the explicit opt-in', () => {
    expect(payloadsAllowed(REMOTE_OPTED_IN)).toBe(true);
  });

  it('treats an unparseable base URL as remote (fails closed)', () => {
    expect(payloadsAllowed({ ...LOOPBACK, baseUrl: 'not a url' })).toBe(false);
  });

  it('does not treat a host merely CONTAINING localhost as loopback', () => {
    // `localhost.evil.com` resolves wherever the attacker wants it to.
    expect(payloadsAllowed({ ...LOOPBACK, baseUrl: 'http://localhost.evil.com/' })).toBe(false);
  });
});

describe('safePayload', () => {
  it('redacts isPrivate content UNCONDITIONALLY — even on loopback', () => {
    // The strongest rule in the module: a private memory's text must never be
    // duplicated into another store, and a trace IS another store.
    expect(safePayload(MEMORY_TEXT, { isPrivate: true }, LOOPBACK)).toEqual({
      redacted: 'private-memory',
    });
  });

  it('redacts isPrivate content even WITH the remote opt-in set', () => {
    expect(safePayload(MEMORY_TEXT, { isPrivate: true }, REMOTE_OPTED_IN)).toEqual({
      redacted: 'private-memory',
    });
  });

  it('redacts on a remote host when the opt-in is absent', () => {
    expect(safePayload(MEMORY_TEXT, {}, REMOTE)).toEqual({ redacted: 'remote-host' });
  });

  it('passes the payload through on loopback for non-private content', () => {
    expect(safePayload(MEMORY_TEXT, {}, LOOPBACK)).toBe(MEMORY_TEXT);
  });

  it('passes the payload through on a remote host with the explicit opt-in', () => {
    expect(safePayload(MEMORY_TEXT, {}, REMOTE_OPTED_IN)).toBe(MEMORY_TEXT);
  });

  it('never returns the original text in any redacting branch', () => {
    // Belt-and-braces: whatever the redaction shape is, it must not carry content.
    for (const cfg of [LOOPBACK, REMOTE, REMOTE_OPTED_IN]) {
      const redacted = safePayload(MEMORY_TEXT, { isPrivate: true }, cfg);
      expect(JSON.stringify(redacted)).not.toContain('therapist');
    }
    expect(JSON.stringify(safePayload(MEMORY_TEXT, {}, REMOTE))).not.toContain('therapist');
  });
});

describe('isTracingEnabled', () => {
  it('is off when neither key is set — dev/CI/tests never emit', () => {
    expect(isTracingEnabled(LOOPBACK)).toBe(false);
  });

  it('is off when only one of the two keys is set', () => {
    expect(isTracingEnabled({ ...LOOPBACK, publicKey: 'pk-only' })).toBe(false);
    expect(isTracingEnabled({ ...LOOPBACK, secretKey: 'sk-only' })).toBe(false);
  });

  it('is on only when both keys are present', () => {
    expect(isTracingEnabled({ ...LOOPBACK, publicKey: 'pk', secretKey: 'sk' })).toBe(true);
  });
});

describe('AC5: the suite itself never emits', () => {
  it('has tracing disabled under the test env, whatever is in the local .env', () => {
    // Reads the REAL process env deliberately (no injected config): this asserts
    // the harness, not the function. `vitest.config.ts` blanks both Langfuse keys
    // so a developer running a local Langfuse does not ship traces of test data
    // into it — the same fake-by-default posture as every other provider (§2.5).
    expect(isTracingEnabled()).toBe(false);
    expect(getLangfuse()).toBeUndefined();
  });
});

describe('safely', () => {
  it('swallows a throwing emit so observability can never fail a request', () => {
    expect(() =>
      safely(() => {
        throw new Error('langfuse exploded');
      }),
    ).not.toThrow();
  });

  it('runs the callback when it does not throw', () => {
    const fn = vi.fn();
    safely(fn);
    expect(fn).toHaveBeenCalledOnce();
  });
});
