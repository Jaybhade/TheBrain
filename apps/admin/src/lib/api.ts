import type { AdminAuditAction, AdminConversationDetail, AdminConversationListResponse, AdminUserListResponse, ApiResponse, AskRequest, AskResponse, AuditLogResponse, AuthResult, CaptureRequest, CaptureResponse, ConfigEntry, ConfigKey, ConfigListResponse, FeatureFlag, FlagExposureStats, FlagListResponse, FlagUpsertRequest, LoginRequest, Memory, MemoryType, Paginated, RevokeSessionsResponse, Tier, UserRole, UserStatusChangeResponse } from '@thebrain/types';

const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';

/**
 * Silent-refresh hook (#51). The AuthProvider registers a callback that does a
 * single `POST /auth/refresh` (the httpOnly cookie rides along) and returns the
 * fresh in-memory access token, or null if the session is gone. The api client
 * stays a plain module — it doesn't import React — so the auth context wires
 * this in on mount.
 */
type RefreshHandler = () => Promise<string | null>;
let refreshHandler: RefreshHandler | null = null;

export function setRefreshHandler(handler: RefreshHandler | null): void {
  refreshHandler = handler;
}

class UnauthorizedError extends Error {}

async function rawRequest<T>(path: string, init: RequestInit | undefined, token?: string): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
    // Always include the httpOnly refresh cookie on cross-origin auth calls.
    credentials: 'include',
    cache: 'no-store',
  });

  if (res.status === 401) {
    throw new UnauthorizedError('Unauthorized');
  }

  // 204 No Content (e.g. DELETE soft-delete) carries no body to parse.
  if (res.status === 204) return undefined as T;

  const body = (await res.json()) as ApiResponse<T>;
  if (!body.ok) {
    throw new Error(body.error.message);
  }
  return body.data;
}

/**
 * Authenticated request with one transparent retry: on a 401 we attempt a single
 * silent refresh and replay the request with the new access token. If refresh
 * also fails, the 401 surfaces to the caller (which redirects to /login).
 */
async function request<T>(path: string, init?: RequestInit, token?: string): Promise<T> {
  try {
    return await rawRequest<T>(path, init, token);
  } catch (err) {
    if (err instanceof UnauthorizedError && refreshHandler) {
      const fresh = await refreshHandler();
      if (fresh) {
        return rawRequest<T>(path, init, fresh);
      }
    }
    if (err instanceof UnauthorizedError) {
      throw new Error('Unauthorized', { cause: err });
    }
    throw err;
  }
}

/** Thin, fully-typed client over the TheBrain API — shares contracts with the backend. */
export const api = {
  login(input: LoginRequest) {
    return rawRequest<AuthResult>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  /**
   * Silent session restore / rotation. The refresh token is sent automatically
   * via the httpOnly cookie (`credentials: 'include'`), so no body is needed.
   */
  refresh() {
    return rawRequest<AuthResult>('/auth/refresh', { method: 'POST' });
  },
  logout() {
    return rawRequest<{ success: boolean }>('/auth/logout', { method: 'POST' });
  },
  /**
   * One page of the user's memories (hottest first). Pass a `cursor` (the
   * previous page's `nextCursor`) to fetch the next page; omit it for the first.
   * Optional browse filters (#56) — free-text `q`, exact `tier`/`type` — are
   * appended as query params; empty/undefined axes are omitted so they apply
   * no constraint. Filters compose (AND) and ride along on every page fetch.
   */
  listMemories(
    token: string,
    opts: { limit?: number; cursor?: string; q?: string; tier?: Tier; type?: MemoryType } = {},
  ) {
    const params = new URLSearchParams({ limit: String(opts.limit ?? 20) });
    if (opts.cursor) params.set('cursor', opts.cursor);
    if (opts.q) params.set('q', opts.q);
    if (opts.tier) params.set('tier', opts.tier);
    if (opts.type) params.set('type', opts.type);
    return request<Paginated<Memory>>(`/memory?${params.toString()}`, undefined, token);
  },
  /**
   * Fetch one memory by id (#53). Used by the detail slide-over when drilling
   * into a linked memory that isn't on the loaded page. Owner-scoped on the
   * server: a memory you don't own (or an unknown id) surfaces as a thrown
   * "Memory not found" error (404) the caller can render as a small note.
   */
  getMemory(token: string, id: string) {
    return request<Memory>(`/memory/${id}`, undefined, token);
  },
  /**
   * Soft-delete a memory (#208, #111): DELETE /memory/:id → 204. Owner-scoped on
   * the server (a foreign/unknown id 404s). Tombstones now; the audited purge job
   * hard-deletes only after the retention window.
   */
  deleteMemory(token: string, id: string) {
    return request<void>(`/memory/${id}`, { method: 'DELETE' }, token);
  },
  getAdminStats(token: string) {
    return request<{
      userCount: number;
      memoryCount: number;
      memoriesByTier: Record<string, number>;
      // Synchronous recall latency (#308) — §13.2 crit 2 "HOT recall sub-200ms".
      // Process-local reservoir; `count === 0` means no recall sampled yet (n/a).
      recallLatency: { count: number; p50: number; p95: number; max: number };
      // Phase-1 exit-gate telemetry (§13.2, #204). `dismissalRate30d` is null when
      // nothing was delivered in the window (n/a, not a misleading 0% pass).
      exitGate: {
        pctWarmOrCooler: number;
        dismissalRate30d: number | null;
        // Per-triage-class dismissal rate (#298): class → % (null when that class
        // had no deliveries in the window).
        dismissalByClass: Record<string, number | null>;
        // Delivered-notification outcome split (#298/#300): `snoozed` is a §07.7
        // re-defer, distinct from `dismissed`.
        outcomeBreakdown: {
          delivered: number;
          dismissed: number;
          engaged: number;
          glad: number;
          notUseful: number;
          snoozed: number;
        };
        consolidationStreakNights: number;
        // Consolidation run-audit incidents over the trailing 14 nights (#309): the
        // "zero data-loss" half of §13.2 crit 3 (0 is the target). The rich per-night
        // panel is #310; this is the count beside the streak.
        consolidationIncidents14d: number;
        insightsSurfacedLast7d: number;
        // Surfacings rated "glad it told me" in the trailing 7 days (#299): the
        // direct ≥1/week signal vs. the fired-count denominator above.
        gladRatedLast7d: number;
        targets: {
          pctWarmOrCooler: number;
          dismissalRate30d: number;
          consolidationStreakNights: number;
          insightsSurfacedLast7d: number;
          // §13.2 HOT recall p95 ceiling in ms (#308).
          hotRecallLatencyMs: number;
        };
        caveats: string[];
      };
    }>('/admin/stats', undefined, token);
  },
  getAdminHealth(token: string) {
    return request<{
      services: Record<string, { status: string }>;
    }>('/admin/health', undefined, token);
  },
  /**
   * Recall. `input` may carry an optional `conversationHistory` (#55) for
   * multi-turn context; it's serialized through as-is. Omitting it is a valid,
   * single-turn ask.
   */
  ask(input: AskRequest, token: string) {
    return request<AskResponse>('/memory/ask', {
      method: 'POST',
      body: JSON.stringify(input),
    }, token);
  },
  /**
   * Capture a memory from the browser (#61). POSTs the same `CaptureRequest`
   * contract the mobile app uses (`source: 'text'`); the server ACKs with the
   * durable memory id and `accepted: true`, then encodes asynchronously.
   */
  capture(input: CaptureRequest, token: string) {
    return request<CaptureResponse>('/memory/capture', {
      method: 'POST',
      body: JSON.stringify(input),
    }, token);
  },
  /** One page of the operator user list (#62). Admin-only; a non-admin call 403s. */
  listUsers(token: string, opts: { page?: number; limit?: number } = {}) {
    const params = new URLSearchParams({
      page: String(opts.page ?? 1),
      limit: String(opts.limit ?? 25),
    });
    return request<AdminUserListResponse>(`/admin/users?${params.toString()}`, undefined, token);
  },
  /** Change a user's role (#62), audited server-side. */
  changeUserRole(token: string, id: string, role: UserRole) {
    return request<{ role: UserRole }>(`/admin/users/${id}/role`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    }, token);
  },
  /** Revoke all of a user's sessions (#62), audited server-side. */
  revokeUserSessions(token: string, id: string) {
    return request<RevokeSessionsResponse>(`/admin/users/${id}/sessions`, { method: 'DELETE' }, token);
  },
  /**
   * Suspend a user account (#267), audited server-side. Superadmin-only; a
   * non-superadmin call 403s. Revokes all sessions + locks both auth gates; data
   * is retained. Returns the new status + count of sessions revoked.
   */
  suspendUser(token: string, id: string) {
    return request<UserStatusChangeResponse>(`/admin/users/${id}/suspend`, { method: 'POST' }, token);
  },
  /** Reactivate a suspended user account (#267), audited server-side. Superadmin-only. */
  reactivateUser(token: string, id: string) {
    return request<UserStatusChangeResponse>(`/admin/users/${id}/reactivate`, { method: 'POST' }, token);
  },
  /**
   * One cursor page of the unified audit trail (#255). Superadmin-only; an
   * `admin` or plain user call 403s. Reverse-chron. Pass a `cursor` (the previous
   * page's `nextCursor`) for the next page; the optional actor/action/target
   * filters compose (AND) and are omitted when unset.
   */
  listAudit(
    token: string,
    opts: { limit?: number; cursor?: string; actor?: string; action?: AdminAuditAction; target?: string } = {},
  ) {
    const params = new URLSearchParams({ limit: String(opts.limit ?? 25) });
    if (opts.cursor) params.set('cursor', opts.cursor);
    if (opts.actor) params.set('actor', opts.actor);
    if (opts.action) params.set('action', opts.action);
    if (opts.target) params.set('target', opts.target);
    return request<AuditLogResponse>(`/admin/audit?${params.toString()}`, undefined, token);
  },
  /**
   * One cursor page of ANOTHER user's ask conversations (#266). Superadmin-only;
   * an `admin` or plain user call 403s. Newest-active thread first; pass a
   * `cursor` (the previous page's `nextCursor`) for the next page. Every read is
   * audited server-side.
   */
  listUserConversations(token: string, userId: string, opts: { limit?: number; cursor?: string } = {}) {
    const params = new URLSearchParams({ limit: String(opts.limit ?? 25) });
    if (opts.cursor) params.set('cursor', opts.cursor);
    return request<AdminConversationListResponse>(
      `/admin/users/${userId}/conversations?${params.toString()}`,
      undefined,
      token,
    );
  },
  /**
   * One conversation of another user + its turns (#266). Superadmin-only. Turns
   * citing a private memory come back redacted (content null, `redacted: true`).
   * Audited server-side.
   */
  getUserConversation(token: string, userId: string, conversationId: string) {
    return request<AdminConversationDetail>(
      `/admin/users/${userId}/conversations/${conversationId}`,
      undefined,
      token,
    );
  },
  /**
   * DB-backed runtime config (#254). Superadmin-only; an `admin` or plain user
   * call 403s. Lists every allowlisted knob with its current value/default/
   * override state/last-changed-by.
   */
  listConfig(token: string) {
    return request<ConfigListResponse>('/admin/config', undefined, token);
  },
  /**
   * Change one runtime-config knob (#254), audited server-side. `value` is
   * validated against the per-key zod schema at the boundary (400 on a bad
   * value). Returns the knob's fresh state.
   */
  setConfig(token: string, key: ConfigKey, value: unknown) {
    return request<ConfigEntry>('/admin/config', {
      method: 'PATCH',
      body: JSON.stringify({ key, value }),
    }, token);
  },
  /**
   * Feature flags (#264). Superadmin-only; an `admin` or plain user call 403s.
   * Lists every flag with its kill switch, rollout %, variants, allowlist, and
   * last-changed provenance.
   */
  listFlags(token: string) {
    return request<FlagListResponse>('/admin/flags', undefined, token);
  },
  /**
   * Create or update one feature flag (#264), audited server-side. Superadmin-only.
   * The body is validated at the boundary (400 on bad input). Returns the flag's
   * fresh state.
   */
  upsertFlag(token: string, key: string, input: FlagUpsertRequest) {
    return request<FeatureFlag>(`/admin/flags/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }, token);
  },
  /** Delete one feature flag (#264), audited server-side. Superadmin-only. */
  deleteFlag(token: string, key: string) {
    return request<{ deleted: true }>(`/admin/flags/${encodeURIComponent(key)}`, { method: 'DELETE' }, token);
  },
  /** Per-variant exposure counts for one flag (#264 A/B readout). Superadmin-only. */
  flagExposures(token: string, key: string) {
    return request<FlagExposureStats>(`/admin/flags/${encodeURIComponent(key)}/exposures`, undefined, token);
  },
};
