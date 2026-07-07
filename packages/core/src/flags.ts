/**
 * Feature-flag evaluation math (#264, epic #90) — framework-free, DETERMINISTIC,
 * and zero-dependency so the API evaluates flags with the same rules everywhere
 * and the whole thing is trivially unit-testable with no DB, no clock, no network.
 *
 * A flag is a boolean or variant knob whose value can VARY PER USER (distinct from
 * runtime config #254, which is one value for the whole system). Evaluation is a
 * pure function of (the flag definition, the userId):
 *
 *   1. KILL SWITCH — `enabled === false` wins over everything: the flag is OFF for
 *      every user regardless of allowlist or rollout (the panic button, issue step 5).
 *   2. ALLOWLIST — a user on the allowlist is always IN (overrides the percentage,
 *      issue AC). The allowlist is the deterministic override for named testers.
 *   3. PERCENTAGE ROLLOUT — otherwise the user is IN iff their STABLE BUCKET (a hash
 *      of `userId + flagKey`, mod 100) is below `rolloutPct`. Same user + same flag
 *      always lands in the same bucket across restarts (the hash is pure), so an A/B
 *      assignment never flips under a user's feet.
 *
 * Bucketing is per-(user, flag): the same user can be IN for one flag and OUT for
 * another at the same rollout %, because the flag key is folded into the hash — so
 * two 50%-flags don't split the population the SAME way (no correlated cohorts).
 *
 * VARIANT SELECTION: when a flag carries `variants` (an ordered, non-empty list),
 * an IN user is assigned one variant by a SECOND stable hash (`userId + flagKey +
 * ':variant'`) mod variants.length — again pure and stable. An OUT user gets the
 * null variant (the control / "not in the experiment"). A boolean flag has no
 * variants; IN → `true`, OUT → `false`.
 */

/**
 * The evaluable shape of a flag — exactly the fields evaluation needs. The
 * repository maps a `feature_flags` row to this; `@thebrain/types` owns the wire
 * contract. Kept minimal + readonly so the math can't mutate its input.
 */
export interface FlagDefinition {
  readonly key: string;
  /** The kill switch: `false` forces the flag OFF for everyone (wins over all else). */
  readonly enabled: boolean;
  /** Ordered variant labels for a variant flag; empty/absent means a boolean flag. */
  readonly variants: readonly string[];
  /** Percentage of the (non-allowlisted) population that is IN, an integer in [0,100]. */
  readonly rolloutPct: number;
  /** User ids that are always IN, overriding the percentage. */
  readonly allowlist: readonly string[];
}

/**
 * The result of evaluating one flag for one user:
 *   - `enabled` — is the user IN the flag (true) or OUT (false)?
 *   - `variant` — the assigned variant label for an IN user of a VARIANT flag; `null`
 *     for a boolean flag or an OUT user (OUT is always the control, never a variant).
 */
export interface FlagEvaluation {
  readonly enabled: boolean;
  readonly variant: string | null;
}

/**
 * FNV-1a 32-bit hash of a string — a small, fast, well-distributed non-crypto hash.
 * We need only a stable, uniform integer per (userId+flagKey); FNV-1a is the classic
 * zero-dependency choice and its avalanche is more than enough for bucketing. Returns
 * an unsigned 32-bit integer.
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    // FNV prime 16777619, done with shifts+adds to stay in 32-bit int math.
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash >>> 0;
}

/**
 * The stable bucket for a (user, flag): `hash(userId + ':' + flagKey) mod 100`, an
 * integer in [0, 99]. Pure — the same inputs always yield the same bucket, so a
 * user's rollout membership never changes across restarts (stability AC). The flag
 * key is folded in so different flags bucket the same user independently.
 */
export function stableBucket(userId: string, flagKey: string): number {
  return fnv1a32(`${userId}:${flagKey}`) % 100;
}

/**
 * The pure evaluation core (#264). Applies, in order: kill switch → allowlist →
 * percentage bucket, then variant assignment for an IN user of a variant flag.
 * `userId` and the flag definition are the ONLY inputs — no clock, no DB, no
 * randomness — so evaluation is deterministic and stable per (user, flag).
 */
export function evaluateFlag(flag: FlagDefinition, userId: string): FlagEvaluation {
  // 1. Kill switch — OFF beats everything.
  if (!flag.enabled) return { enabled: false, variant: null };

  // 2. Allowlist — always IN, overriding the percentage.
  // 3. Otherwise the stable percentage bucket decides membership.
  const inFlag = flag.allowlist.includes(userId) || stableBucket(userId, flag.key) < flag.rolloutPct;
  if (!inFlag) return { enabled: false, variant: null };

  // A boolean flag (no variants): IN → true with no variant label.
  if (flag.variants.length === 0) return { enabled: true, variant: null };

  // A variant flag: assign one variant by a SECOND stable hash so the split is
  // independent of the membership bucket and stable per (user, flag).
  const idx = fnv1a32(`${userId}:${flag.key}:variant`) % flag.variants.length;
  return { enabled: true, variant: flag.variants[idx] ?? null };
}
