import { z } from 'zod';

/**
 * Feature flags + A/B experiments (#264, epic #90) — the cross-surface contract.
 *
 * A feature flag is a DB-backed, operator-managed knob whose value can VARY PER
 * USER: a boolean flag (on/off for a rollout %) or a variant flag (an A/B/n split).
 * This is DELIBERATELY DISTINCT from runtime config (#254): config is ONE value for
 * the whole system; a flag is per-user variance by design (targeting + stable
 * bucketing). The evaluation math is pure and lives in `@thebrain/core`
 * (`evaluateFlag`); this file owns the wire shapes + zod boundary validation.
 *
 * Flags are CREATED by the operator at runtime (unlike the fixed config allowlist),
 * so there is no code "registry" gating which keys exist — the DB is the source of
 * truth. The small set of `KNOWN_FLAG_KEYS` below are the keys server-side consumers
 * reference in code (so a typo is a compile error); they are seeded on migration so
 * they always resolve, but the operator may add arbitrary further keys from the UI.
 */

/**
 * A flag key: lowercase dotted segments (`inform.feedbackCopy`), 1–64 chars. The
 * same shape as a config key so the two admin surfaces feel consistent. Kept
 * permissive enough for operator-created keys while rejecting whitespace/garbage.
 */
export const flagKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9]*(\.[a-z0-9]+)*$/i, 'must be dotted lowercase segments, e.g. inform.feedbackCopy');

/**
 * The flag keys server-side code references directly (compile-checked). These are
 * SEEDED by the #264 migration so they always resolve to a definition; the operator
 * can create additional keys at runtime that aren't listed here.
 */
export const KNOWN_FLAG_KEYS = {
  /**
   * The ONE real consumer wired for #264 (issue step 6): a variant flag that
   * chooses the INFORM-feed feedback-prompt copy. Evaluated server-side on
   * `GET /notifications`; the resolved variant rides back on the feed response so
   * the client renders the matching copy, and the evaluation logs an exposure so
   * the A/B is readable in `/admin/stats`.
   */
  informFeedbackCopy: 'inform.feedbackCopy',
} as const;

/** The two seeded variants for `inform.feedbackCopy` — control vs. a warmer prompt. */
export const INFORM_FEEDBACK_COPY_VARIANTS = ['control', 'warm'] as const;

/**
 * One feature flag as stored + surfaced to the operator UI. `variants` empty means a
 * BOOLEAN flag; non-empty means a VARIANT (A/B/n) flag. `rolloutPct` is the % of the
 * non-allowlisted population that is IN (stable per-user bucketing decides who).
 * `enabled=false` is the KILL SWITCH — OFF for everyone regardless of rollout/allowlist.
 */
export const featureFlagSchema = z.object({
  key: flagKeySchema,
  description: z.string().max(500),
  /** Kill switch: false forces the flag OFF for everyone (wins over all else). */
  enabled: z.boolean(),
  /** Ordered variant labels; empty = boolean flag. Each label 1–64 chars, unique. */
  variants: z
    .array(z.string().min(1).max(64))
    .max(16)
    .refine((v) => new Set(v).size === v.length, { message: 'variant labels must be unique' }),
  /** Percentage of the (non-allowlisted) population that is IN — integer in [0, 100]. */
  rolloutPct: z.number().int().min(0).max(100),
  /** User ids always IN, overriding the percentage. */
  allowlist: z.array(z.string().uuid()),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
});
export type FeatureFlag = z.infer<typeof featureFlagSchema>;

/** GET /admin/flags response: every flag, newest-changed first. */
export const flagListResponseSchema = z.object({
  flags: z.array(featureFlagSchema),
});
export type FlagListResponse = z.infer<typeof flagListResponseSchema>;

/**
 * PUT /admin/flags/:key body — create or update one flag. `key` comes from the path,
 * so the body carries only the mutable fields. `variants`/`allowlist` default to
 * empty so a minimal boolean-flag create is `{ enabled, rolloutPct }`.
 */
export const flagUpsertRequestSchema = z.object({
  description: z.string().max(500).default(''),
  enabled: z.boolean(),
  variants: z
    .array(z.string().min(1).max(64))
    .max(16)
    .refine((v) => new Set(v).size === v.length, { message: 'variant labels must be unique' })
    .default([]),
  rolloutPct: z.number().int().min(0).max(100),
  allowlist: z.array(z.string().uuid()).default([]),
});
export type FlagUpsertRequest = z.infer<typeof flagUpsertRequestSchema>;

/**
 * The evaluated feature-flag SNAPSHOT for one user — a map of flag key → the value
 * that user sees right now. A boolean flag maps to `true`/`false`; a variant flag
 * maps to its assigned variant string, or `false` when the user is OUT (control).
 * This is what a client receives (bucketing already resolved server-side, never
 * shipped to the client — issue step 4).
 */
export const flagSnapshotSchema = z.record(z.string(), z.union([z.boolean(), z.string()]));
export type FlagSnapshot = z.infer<typeof flagSnapshotSchema>;

/**
 * One flag's exposure roll-up for `/admin/stats` (#264 readout, issue step 6): how
 * many DISTINCT users have been exposed to each variant. `null` variant is bucketed
 * under the `control` key so a boolean flag / OUT users are still countable.
 */
export const flagExposureStatsSchema = z.object({
  key: z.string(),
  /** variant label → distinct exposed-user count. Boolean/OUT exposures use 'control'. */
  byVariant: z.record(z.string(), z.number().int().nonnegative()),
  total: z.number().int().nonnegative(),
});
export type FlagExposureStats = z.infer<typeof flagExposureStatsSchema>;
