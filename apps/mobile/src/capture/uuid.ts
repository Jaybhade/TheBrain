import * as Crypto from 'expo-crypto';

/**
 * A v4 UUID for the capture idempotency key. Prefers expo-crypto (native +
 * modern web); falls back to the Web Crypto API where available.
 */
export function randomUUID(): string {
  if (typeof Crypto.randomUUID === 'function') return Crypto.randomUUID();
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  // Last-resort RFC4122-ish fallback (non-cryptographic) so the app never crashes.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
