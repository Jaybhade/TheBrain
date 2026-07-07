/**
 * Tiny semver comparison — the app version gate (#263) needs only `major.minor.patch`
 * ordering, so we parse it ourselves rather than pull a dependency (issue "How to do
 * it" step 4). Deliberately NOT a full semver implementation: no pre-release tags, no
 * build metadata, no ranges. A version is exactly three non-negative integers.
 *
 * Framework-free and pure so the API (endpoint validation) and the mobile client (boot
 * gate) compare versions the SAME way.
 */

/** A parsed `major.minor.patch` triple. */
export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** Matches exactly `N.N.N` with no leading zeros ambiguity, no extra segments. */
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/**
 * Parse a `major.minor.patch` string, or return `null` if it is not exactly three
 * non-negative integers. Callers decide what a null means (the gate FAILS OPEN — an
 * unparseable running version is treated as "do not block").
 */
export function parseSemVer(input: string): SemVer | null {
  const m = SEMVER_RE.exec(input.trim());
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  // Number() of a digit-only string is always a finite non-negative int here; the
  // guard is belt-and-suspenders for absurd lengths that overflow to Infinity.
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return { major, minor, patch };
}

/** True iff `input` is a valid `major.minor.patch` string (for zod `.refine`). */
export function isSemVer(input: string): boolean {
  return parseSemVer(input) !== null;
}

/**
 * Compare two parsed versions: negative if `a < b`, 0 if equal, positive if `a > b`.
 * Ordering is major, then minor, then patch.
 */
export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Is the running `current` version strictly below `floor`? Both are strings; if EITHER
 * fails to parse the answer is `false` — the gate FAILS OPEN (a bad version string must
 * never brick the app, ui-spec M2 / issue step 3). Used for both the hard min gate and
 * the soft recommended nudge.
 */
export function isBelow(current: string, floor: string): boolean {
  const c = parseSemVer(current);
  const f = parseSemVer(floor);
  if (!c || !f) return false;
  return compareSemVer(c, f) < 0;
}

/** The three states of the mobile app version gate (#263). */
export type VersionGateState = 'ok' | 'blocked' | 'nudge';

/**
 * The pure gate decision (framework-free so it is trivially unit-testable without any
 * Expo/RN modules): given the RUNNING version and the two operator floors, which gate
 * state applies?
 *
 *   - running < minSupportedVersion  → 'blocked' (hard, full-screen, no dismiss)
 *   - running < recommendedVersion   → 'nudge'   (soft, dismissible)
 *   - otherwise                      → 'ok'
 *
 * `current` may be `null` (the client couldn't determine its running version) → 'ok':
 * the gate FAILS OPEN and never blocks on an unknown version.
 */
export function decideVersionGate(
  current: string | null,
  minSupportedVersion: string,
  recommendedVersion: string,
): VersionGateState {
  if (current === null) return 'ok';
  if (isBelow(current, minSupportedVersion)) return 'blocked';
  if (isBelow(current, recommendedVersion)) return 'nudge';
  return 'ok';
}
