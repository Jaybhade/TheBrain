import { createHash, randomBytes } from 'node:crypto';

/**
 * Deterministic + time-ordered id helpers for the multi-object split (#102,
 * §04.5, ADR-0001 §3). Zero-dependency, `node:crypto`-only (the repo pins an old
 * `uuid` major that exposes no v7), so these live beside the encoder rather than
 * pulling a new runtime dep.
 *
 * The split's idempotency rests on TWO ids working together:
 *  - a UUIDv7 `parent_capture` stamped ONCE at capture — time-ordered so sibling
 *    objects (and the capture row itself) sort by when they were written; and
 *  - deterministic child ids `uuid5(parent_capture, n)` — the SAME parent + index
 *    always yields the SAME id, so a re-processed capture re-derives the exact
 *    child ids and an `ON CONFLICT DO NOTHING` insert is a no-op (AC2).
 */

/** Format 16 raw bytes as the canonical 8-4-4-4-12 hyphenated UUID string. */
function formatUuid(bytes: Buffer): string {
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Mint a UUIDv7 (RFC 9562) — a 48-bit big-endian Unix-millisecond timestamp
 * followed by 74 bits of randomness, with the version (7) and variant nibbles
 * set. Time-ordered: two v7 ids compare in creation order, so `parent_capture`
 * keys sort by capture time.
 *
 * `now` is INJECTED (§2.6): the timestamp is a pure function of the passed clock,
 * so a test can pin it and assert ordering without touching the wall clock. Only
 * the 74 random bits are non-deterministic — that is by design (a v7 is a unique
 * key, not a content hash; the DETERMINISTIC dedup key is {@link uuid5}).
 */
export function uuidv7(now: Date): string {
  const bytes = randomBytes(16);
  const ms = now.getTime();

  // 48-bit millisecond timestamp, big-endian, in bytes 0..5.
  bytes.writeUIntBE(ms, 0, 6);

  // Version 7 in the high nibble of byte 6 (keep the low nibble's randomness).
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  // RFC 4122 variant (10xx) in the high bits of byte 8.
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  return formatUuid(bytes);
}

/**
 * Derive a deterministic RFC-4122 v5 (SHA-1, name-based) UUID from a `namespace`
 * UUID and a `name`. Same (namespace, name) → same UUID, always — the property
 * the object-level dedup relies on: child `n` of a given `parent_capture` has a
 * stable id across re-encodes/replays, so `ON CONFLICT DO NOTHING` collapses a
 * duplicate insert to a no-op (AC2).
 *
 * Pure: no clock, no randomness. The namespace is hashed as its 16 raw bytes
 * (per the spec), then the name's UTF-8 bytes; the first 16 bytes of the digest
 * become the UUID with the version/variant nibbles overwritten.
 */
export function uuid5(namespace: string, name: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8]! & 0x3f) | 0x80; // RFC 4122 variant
  return formatUuid(hash);
}

/**
 * The stable child id for object index `n` under a `parentCapture` — a thin,
 * self-documenting wrapper over {@link uuid5} so the encoder and capture path
 * name the same convention (`uuid5(parent_capture, String(n))`). Index 0 is the
 * capture row itself; 1..N-1 are the split siblings.
 */
export function childObjectId(parentCapture: string, n: number): string {
  return uuid5(parentCapture, String(n));
}
