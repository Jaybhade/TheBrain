import { describe, expect, it } from 'vitest';
import { GENERIC_MESSAGE, NETWORK_MESSAGE, toUserMessage } from './errors';

describe('toUserMessage', () => {
  it('passes a friendly Error message through unchanged', () => {
    expect(toUserMessage(new Error('That memory could not be found.'))).toBe(
      'That memory could not be found.',
    );
  });

  it('falls back to the generic message for a JSON-string message (no raw JSON leaked)', () => {
    expect(toUserMessage(new Error('{"error":"boom","code":500}'))).toBe(GENERIC_MESSAGE);
    expect(toUserMessage(new Error('[{"id":1}]'))).toBe(GENERIC_MESSAGE);
  });

  it('falls back to the generic message for a stacky message (no stack trace leaked)', () => {
    const stacky = 'Cannot read properties of undefined\n    at foo (/app/x.js:1:1)';
    expect(toUserMessage(new Error(stacky))).toBe(GENERIC_MESSAGE);
  });

  it('maps a "Failed to fetch" TypeError to the network message', () => {
    expect(toUserMessage(new TypeError('Failed to fetch'))).toBe(NETWORK_MESSAGE);
  });

  it('maps a NetworkError message to the network message', () => {
    expect(toUserMessage(new Error('NetworkError when attempting to fetch resource.'))).toBe(
      NETWORK_MESSAGE,
    );
  });

  it('maps a 5xx-ish message to the network message', () => {
    expect(toUserMessage(new Error('502 Bad Gateway'))).toBe(NETWORK_MESSAGE);
    expect(toUserMessage(new Error('Internal Server Error (500)'))).toBe(NETWORK_MESSAGE);
  });

  it('returns the generic message for non-Error inputs (string / object / undefined / null)', () => {
    expect(toUserMessage('some string')).toBe(GENERIC_MESSAGE);
    expect(toUserMessage({ message: 'object' })).toBe(GENERIC_MESSAGE);
    expect(toUserMessage(undefined)).toBe(GENERIC_MESSAGE);
    expect(toUserMessage(null)).toBe(GENERIC_MESSAGE);
  });

  it('returns the generic message for an Error with an empty message', () => {
    expect(toUserMessage(new Error(''))).toBe(GENERIC_MESSAGE);
    expect(toUserMessage(new Error('   '))).toBe(GENERIC_MESSAGE);
  });
});
