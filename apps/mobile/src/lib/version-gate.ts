import { useEffect, useState } from 'react';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { decideVersionGate, type VersionGateState } from '@thebrain/core';
import { api } from './api';

/**
 * Mobile app version gate (#263). On boot the client fetches the two floors from the
 * UNAUTHENTICATED `GET /meta/client-config` and compares the RUNNING version against
 * them with the pure `isBelow` helper from `@thebrain/core`:
 *
 *   - running < minSupportedVersion  → 'blocked' (full-screen hard gate, no dismiss)
 *   - running < recommendedVersion   → 'nudge'   (one-time dismissible banner)
 *   - otherwise                      → 'ok'      (normal boot)
 *
 * FAIL OPEN (ui-spec M2): the gate starts 'ok', and if the endpoint is unreachable —
 * or the payload / running version is unparseable — it STAYS 'ok'. A config outage
 * must never brick capture. The gate only ever moves to 'blocked'/'nudge' on a
 * definitive answer from the server.
 */
export type GateState = VersionGateState;

/** Where a dismissed nudge is remembered, so it shows at most once per recommended bump. */
const NUDGE_DISMISSED_KEY = 'version_nudge_dismissed_for';

/** The running app version, or `null` if Expo can't report one (→ fail open). */
export function runningVersion(): string | null {
  return Constants.expoConfig?.version ?? null;
}

/**
 * Boot hook driving the gate. Returns the resolved state plus a `dismissNudge`
 * callback. Starts 'ok' and only ever tightens on a successful server answer, so the
 * very first render (and any failure) shows the app normally.
 */
export function useVersionGate(): { state: GateState; dismissNudge: () => void } {
  const [state, setState] = useState<GateState>('ok');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const cfg = await api.clientConfig();
        const decided = decideVersionGate(
          runningVersion(),
          cfg.minSupportedVersion,
          cfg.recommendedVersion,
        );
        if (cancelled) return;

        // A hard block is unconditional. A soft nudge is suppressed if the user has
        // already dismissed it for THIS recommended version (so it shows once).
        if (decided === 'nudge') {
          const dismissedFor = await SecureStore.getItemAsync(NUDGE_DISMISSED_KEY).catch(() => null);
          if (!cancelled && dismissedFor === cfg.recommendedVersion) {
            setState('ok');
            return;
          }
        }
        if (!cancelled) setState(decided);
      } catch {
        // FAIL OPEN — endpoint unreachable / bad payload. Leave the app usable.
        if (!cancelled) setState('ok');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const dismissNudge = (): void => {
    setState('ok');
    // Remember dismissal against the current recommended version, best-effort.
    void (async () => {
      try {
        const cfg = await api.clientConfig();
        await SecureStore.setItemAsync(NUDGE_DISMISSED_KEY, cfg.recommendedVersion);
      } catch {
        // Best-effort; a failed persist just means the nudge may reappear next launch.
      }
    })();
  };

  return { state, dismissNudge };
}
