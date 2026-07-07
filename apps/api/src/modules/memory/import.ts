import { createHash } from 'node:crypto';
import type { ImportItem } from '@thebrain/types';

/**
 * Pure helpers for the bulk-import verb (#63) — deterministic, no DB/IO, so the
 * idempotency keying + per-item validation are unit-testable in isolation. The
 * DB orchestration lives in the memory service.
 */

/** An item is valid to import iff it has non-whitespace text. */
export function isValidImportItem(item: ImportItem): boolean {
  return item.text.trim().length > 0;
}

/**
 * Deterministic idempotency key for an import item (#63 AC7): re-importing the
 * SAME text with the SAME `createdAt` must not create a duplicate. We hash
 * `text|createdAt` and format the first 128 bits as a UUID, so it drops straight
 * into the existing `uuid` idempotency_key column + its unique (user_id,
 * idempotency_key) index — the same dedup path capture uses. A missing
 * `createdAt` hashes as empty, so two undated imports of identical text collapse
 * to one (the intended "no duplicates" behaviour).
 */
export function contentIdempotencyKey(text: string, createdAt?: string): string {
  const hash = createHash('sha256').update(`${text}|${createdAt ?? ''}`).digest('hex');
  // Format the first 32 hex chars (128 bits) as canonical UUID 8-4-4-4-12.
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}
