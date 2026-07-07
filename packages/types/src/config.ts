import { z } from 'zod';

/**
 * DB-backed runtime config (#254, epic #90) — the operator-tunable system knobs.
 *
 * A DELIBERATE, SMALL ALLOWLIST: only knobs that have actually needed tuning at
 * runtime live here, each with a zod schema (the boundary validation) and a code
 * DEFAULT (the value in effect until an operator overrides it in the DB). The
 * config service reads the DB row for a key and, if absent, falls back to the
 * default — so a fresh install behaves exactly like the hardcoded constants did.
 *
 * Explicitly OUT OF SCOPE (stated on the ticket, kept here so the boundary is
 * self-documenting):
 *   - MODEL / VENDOR selection — stays in the router's own config (ADR-0002).
 *   - HEAT constants: tier thresholds, half-lives, decay — pure `packages/core`
 *     math; changing them is an ADR-level decision, not a runtime knob.
 *
 * Each entry pairs a zod schema (validate) with a default (fallback). The
 * `CONFIG_REGISTRY` is the single source of the allowlist; the route rejects
 * any key not in it, and the per-key schema rejects any invalid value.
 */

/* ── recall.confidenceBands (§05.6, ADR-0007) ─────────────────────────────────
 * The two floors of the recall honesty gate: at/above `answer` recall answers;
 * below `miss` it reports an honest miss; between them it hedges/clarifies. Both
 * in [0,1] and `answer` must be strictly above `miss` (an empty hedge band is a
 * misconfiguration). The code defaults mirror CONFIDENCE_ANSWER / CONFIDENCE_MISS.
 */
export const recallConfidenceBandsSchema = z
  .object({
    answer: z.number().min(0).max(1),
    miss: z.number().min(0).max(1),
  })
  .refine((v) => v.answer > v.miss, {
    message: 'answer band floor must be strictly greater than miss band ceiling',
  });
export type RecallConfidenceBands = z.infer<typeof recallConfidenceBandsSchema>;

/* ── notifications.tokenBucket (#117, ADR-0004) ───────────────────────────────
 * The per-user anti-spam token bucket: burst `capacity` and sustained
 * `refillPerHour`. Both positive; capacity is an integer count of pushes.
 */
export const notificationsTokenBucketSchema = z.object({
  capacity: z.number().int().min(1).max(100),
  refillPerHour: z.number().min(0.1).max(1000),
});
export type NotificationsTokenBucket = z.infer<typeof notificationsTokenBucketSchema>;

/* ── notifications.quietHours.default (#116, ADR-0004) ─────────────────────────
 * The default overnight quiet window in LOCAL hours: `startHour` inclusive,
 * `endHour` exclusive; `start > end` wraps midnight (the 22→8 default). Hours are
 * integers in [0, 24) and must differ (an empty/all-day window is out of scope).
 */
export const notificationsQuietHoursSchema = z
  .object({
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(0).max(23),
  })
  .refine((v) => v.startHour !== v.endHour, {
    message: 'quiet-hours startHour and endHour must differ',
  });
export type NotificationsQuietHours = z.infer<typeof notificationsQuietHoursSchema>;

/* ── app.minSupportedVersion / app.recommendedVersion (#263, epic #90) ─────────
 * The mobile app version gate. `minSupportedVersion` is the HARD floor: a client
 * running strictly below it sees a blocking "update required" screen on next
 * launch. `recommendedVersion` is the SOFT floor: below it (but at/above min) the
 * client shows a one-time dismissible nudge. Both are `major.minor.patch` strings.
 *
 * These are two independent single-value knobs (not one object) so an operator can
 * bump either alone from the config panel; each is audited separately (#255). The
 * client fetches both from the UNAUTHENTICATED `GET /meta/client-config` and
 * compares with the pure `isBelow` helper in `@thebrain/core` — the gate FAILS OPEN
 * if the endpoint is unreachable (ui-spec M2).
 *
 * Defaults are the current shipped mobile version (`apps/mobile/app.json`), i.e. a
 * fresh install gates NOTHING until an operator raises a floor.
 */
const semverStringSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, 'must be a major.minor.patch version string');
export const appMinSupportedVersionSchema = semverStringSchema;
export type AppMinSupportedVersion = z.infer<typeof appMinSupportedVersionSchema>;
export const appRecommendedVersionSchema = semverStringSchema;
export type AppRecommendedVersion = z.infer<typeof appRecommendedVersionSchema>;

/**
 * One config key's contract: its zod `schema` (boundary validation) and its
 * code `default` (the value in effect until a DB row overrides it), plus a
 * human-readable `description` for the operator UI.
 */
export interface ConfigKeyDef<T> {
  readonly schema: z.ZodType<T>;
  readonly default: T;
  readonly description: string;
}

/**
 * THE ALLOWLIST. The single source of truth for which knobs are runtime-tunable,
 * their validation, and their defaults. Adding a knob is a deliberate edit here
 * (schema + default) — nothing else in the system can widen the surface.
 */
export const CONFIG_REGISTRY = {
  'recall.confidenceBands': {
    schema: recallConfidenceBandsSchema,
    default: { answer: 0.75, miss: 0.45 },
    description: 'Recall confidence bands (§05.6): answer floor and miss ceiling.',
  } satisfies ConfigKeyDef<RecallConfidenceBands>,
  'notifications.tokenBucket': {
    schema: notificationsTokenBucketSchema,
    default: { capacity: 6, refillPerHour: 4 },
    description: 'Per-user notification token bucket (#117): burst capacity + hourly refill.',
  } satisfies ConfigKeyDef<NotificationsTokenBucket>,
  'notifications.quietHours.default': {
    schema: notificationsQuietHoursSchema,
    default: { startHour: 22, endHour: 8 },
    description: 'Default overnight quiet-hours window (#116), local hours.',
  } satisfies ConfigKeyDef<NotificationsQuietHours>,
  'app.minSupportedVersion': {
    schema: appMinSupportedVersionSchema,
    default: '0.1.0',
    description:
      'Mobile hard version gate (#263): clients strictly below this see a blocking update screen. Bumping it force-locks every older client on next launch.',
  } satisfies ConfigKeyDef<AppMinSupportedVersion>,
  'app.recommendedVersion': {
    schema: appRecommendedVersionSchema,
    default: '0.1.0',
    description:
      'Mobile soft version gate (#263): clients below this (but at/above min) see a one-time dismissible update nudge.',
  } satisfies ConfigKeyDef<AppRecommendedVersion>,
} as const;

/** A valid config key (union of the allowlist). */
export type ConfigKey = keyof typeof CONFIG_REGISTRY;

/** The allowlisted config keys — the ONLY keys a PATCH may target. */
export const CONFIG_KEYS = Object.keys(CONFIG_REGISTRY) as ConfigKey[];
export const configKeySchema = z.enum(Object.keys(CONFIG_REGISTRY) as [ConfigKey, ...ConfigKey[]]);

/** The value type for a given config key. */
export type ConfigValue<K extends ConfigKey> = z.infer<(typeof CONFIG_REGISTRY)[K]['schema']>;

/**
 * PATCH /admin/config body: a single `{ key, value }`. `value` is validated
 * against the per-key schema in the service (a zod union can't narrow value by
 * key at the boundary), so here it is an opaque `unknown` the service checks.
 */
export const configPatchRequestSchema = z.object({
  key: configKeySchema,
  value: z.unknown(),
});
export type ConfigPatchRequest = z.infer<typeof configPatchRequestSchema>;

/**
 * One knob as surfaced to the operator UI: its key, current effective value, the
 * code default (so the UI shows drift), whether it's currently overridden in the
 * DB, and — when overridden — who last changed it and when.
 */
export const configEntrySchema = z.object({
  key: configKeySchema,
  value: z.unknown(),
  default: z.unknown(),
  description: z.string(),
  overridden: z.boolean(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type ConfigEntry = z.infer<typeof configEntrySchema>;

/** GET /admin/config response: every allowlisted knob and its current state. */
export const configListResponseSchema = z.object({
  entries: z.array(configEntrySchema),
});
export type ConfigListResponse = z.infer<typeof configListResponseSchema>;

/**
 * GET /meta/client-config response (#263). The UNAUTHENTICATED, minimal client
 * bootstrap payload: just the two version-gate floors, read from the runtime-config
 * allowlist above. Deliberately carries NOTHING user-specific — a blocked client may
 * not be able to log in, so this endpoint must be reachable without a session and
 * must never leak per-user data. (#264 will later add a feature-flag snapshot here.)
 */
export const clientConfigResponseSchema = z.object({
  minSupportedVersion: appMinSupportedVersionSchema,
  recommendedVersion: appRecommendedVersionSchema,
  /**
   * The caller's evaluated feature-flag snapshot (#264). PRESENT only when the
   * request carried a valid session (the endpoint is otherwise unauthenticated —
   * the version gate must stay reachable logged-out, so `flags` is optional). Keys
   * map to a boolean (boolean flag) or a variant string; bucketing is resolved
   * server-side and NEVER shipped to the client. Absent for an anonymous caller.
   */
  flags: z.record(z.string(), z.union([z.boolean(), z.string()])).optional(),
});
export type ClientConfigResponse = z.infer<typeof clientConfigResponseSchema>;
