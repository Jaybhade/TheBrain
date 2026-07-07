import { z } from 'zod';
import { isoDateTime, uuid } from './common.js';
import { confidenceBandSchema } from './verbs.js';

/**
 * Auth contracts — consumed by the API auth module and both clients.
 */

export const USER_ROLES = ['user', 'admin', 'superadmin'] as const;
export const userRoleSchema = z.enum(USER_ROLES);
export type UserRole = z.infer<typeof userRoleSchema>;

/**
 * Account lifecycle status (#267, epic #90). An `active` account behaves
 * normally; a `suspended` account is locked out at both auth gates (login/refresh
 * rejected, in-flight access tokens rejected by `requireAuth`) and stops
 * receiving side effects (notifications, nightly consolidation) — with NO data
 * change (invariant §2.3). Suspension is fully reversible via reactivation.
 */
export const USER_STATUSES = ['active', 'suspended'] as const;
export const userStatusSchema = z.enum(USER_STATUSES);
export type UserStatus = z.infer<typeof userStatusSchema>;

/** Public user shape — never includes secrets. */
export const userSchema = z.object({
  id: uuid,
  email: z.string().email(),
  displayName: z.string().min(1).max(80),
  role: userRoleSchema,
  /** Account lifecycle status (#267). Defaults to `active` on registration. */
  status: userStatusSchema,
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});
export type User = z.infer<typeof userSchema>;

/** JWT payload carried in the access token. */
export const jwtPayloadSchema = z.object({
  sub: uuid,
  email: z.string().email(),
  role: userRoleSchema,
});
export type JwtPayload = z.infer<typeof jwtPayloadSchema>;

/** Access + refresh token pair. */
export const authTokensSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number().int().positive(),
});
export type AuthTokens = z.infer<typeof authTokensSchema>;

export const registerRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  displayName: z.string().min(1).max(80),
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const refreshRequestSchema = z.object({
  refreshToken: z.string().min(1),
});
export type RefreshRequest = z.infer<typeof refreshRequestSchema>;

/** Response returned by register / login / refresh. */
export const authResultSchema = z.object({
  user: userSchema,
  tokens: authTokensSchema,
});
export type AuthResult = z.infer<typeof authResultSchema>;

/* ── Admin user management (#62) ─────────────────────────────────────────── */

/** One row in the operator user list — public fields + usage signals. */
export const adminUserSummarySchema = z.object({
  id: uuid,
  email: z.string().email(),
  displayName: z.string(),
  role: userRoleSchema,
  /** Account lifecycle status (#267) — drives the operator list's status badge + suspend/reactivate action. */
  status: userStatusSchema,
  /** Count of the user's memories (all statuses) — a usage signal for operators. */
  memoryCount: z.number().int().nonnegative(),
  createdAt: isoDateTime,
  /** Last time the user was issued a session (login/refresh); null if never since the column landed. */
  lastActiveAt: isoDateTime.nullable(),
});
export type AdminUserSummary = z.infer<typeof adminUserSummarySchema>;

/**
 * The result of suspending / reactivating a user (#267). Echoes the new status
 * so the operator UI can flip the badge without a re-fetch; `revokedCount` is the
 * number of live sessions killed by a suspend (0 for a reactivate).
 */
export const userStatusChangeResponseSchema = z.object({
  status: userStatusSchema,
  revokedCount: z.number().int().nonnegative(),
});
export type UserStatusChangeResponse = z.infer<typeof userStatusChangeResponseSchema>;

/** Query for the paginated admin user list. Page-based, 25 per page by default. */
export const adminUserListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminUserListQuery = z.infer<typeof adminUserListQuerySchema>;

/** One page of the operator user list. */
export const adminUserListResponseSchema = z.object({
  users: z.array(adminUserSummarySchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().min(1),
  limit: z.number().int().min(1),
});
export type AdminUserListResponse = z.infer<typeof adminUserListResponseSchema>;

/** Body for changing a user's role (user ↔ admin). */
export const changeUserRoleRequestSchema = z.object({ role: userRoleSchema });
export type ChangeUserRoleRequest = z.infer<typeof changeUserRoleRequestSchema>;

/** The result of revoking a user's sessions. */
export const revokeSessionsResponseSchema = z.object({ revokedCount: z.number().int().nonnegative() });
export type RevokeSessionsResponse = z.infer<typeof revokeSessionsResponseSchema>;

/** The audited admin actions (#62, #262, #253, #267, #254) — every one writes an admin_audit_log row. */
export const ADMIN_AUDIT_ACTIONS = [
  'role_change',
  'session_revoke',
  // #262 — operator-initiated notification to a user.
  'operator_notify',
  // #253 — the sanctioned cross-user memory reads (operator browser). Every
  // access to ANOTHER user's memories emits one of these rows.
  'memory_list_view',
  'memory_detail_view',
  // #267 — user lifecycle: suspend an account (locks both auth gates + halts
  // side effects, sessions revoked) and reactivate it. Data is untouched (§2.3).
  'user_suspend',
  'user_reactivate',
  // #254 — a superadmin changed a runtime config knob. `detail` carries the
  // key and the before/after values; `targetRef` is the config key.
  'config_change',
  // #266 — the sanctioned cross-user READ of another user's ask conversations
  // (operator recall-quality view). Every access to ANOTHER user's threads emits
  // one of these rows; `targetRef` is the conversation id on the detail read.
  'conversation_list_view',
  'conversation_detail_view',
  // #264 — a superadmin created/updated/deleted a feature flag. `detail` carries
  // the before/after flag definition; `targetRef` is the flag key.
  'flag_change',
] as const;
export const adminAuditActionSchema = z.enum(ADMIN_AUDIT_ACTIONS);
export type AdminAuditAction = z.infer<typeof adminAuditActionSchema>;

/* ── Cross-user memory browser (#253, epic #90) ──────────────────────────────
 * The ONE sanctioned exception to the user-isolation invariant (§2.1): a
 * SUPERADMIN operator reading another user's memories. Distinct query/response
 * contracts from the owner-facing browser, so the owner-scoped path is never
 * widened to serve this. Every read here is audited (see ADMIN_AUDIT_ACTIONS).
 */

/** Filters + pagination for the operator cross-user memory list. Mirrors the
 * owner-facing browser's shape (tier/type/q), page-based like the user list. */
export const adminMemoryListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  tier: z.enum(['hot', 'warm', 'cool', 'cold']).optional(),
  type: z.enum(['episodic', 'semantic', 'procedural', 'prospective']).optional(),
  q: z.string().min(1).max(200).optional(),
});
export type AdminMemoryListQuery = z.infer<typeof adminMemoryListQuerySchema>;

/**
 * One row in the operator cross-user memory list. Content-bearing fields
 * (`text`/`summary`) are NULL when `isPrivate` — a private memory is surfaced
 * as a fenced placeholder to the operator exactly as the third-party fence
 * (§2.2) treats it for the owner: the operator sees that it EXISTS and its
 * metadata, never its content. `redacted` flags that fencing to the UI.
 */
export const adminMemoryViewSchema = z.object({
  id: uuid,
  type: z.string(),
  status: z.string(),
  tier: z.string(),
  heat: z.number(),
  isPrivate: z.boolean(),
  /** True when content was fenced (`isPrivate`) — the UI labels it. */
  redacted: z.boolean(),
  /** null when redacted (private) — never the private content. */
  text: z.string().nullable(),
  summary: z.string().nullable(),
  tags: z.array(z.string()),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});
export type AdminMemoryView = z.infer<typeof adminMemoryViewSchema>;

/** One page of another user's memories, for the operator browser. */
export const adminMemoryListResponseSchema = z.object({
  userId: uuid,
  memories: z.array(adminMemoryViewSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().min(1),
  limit: z.number().int().min(1),
});
export type AdminMemoryListResponse = z.infer<typeof adminMemoryListResponseSchema>;

/* ── Cross-user ask-conversation view (#266, epic #90) ───────────────────────
 * The recall-quality debugging surface: a SUPERADMIN operator reading another
 * user's persisted ask conversations (#265) — threads, turns, what was cited, at
 * what confidence — READ-ONLY and audited. Distinct contracts from the owner's
 * own conversation endpoints so the owner-scoped path is never widened to serve
 * this (§2.1). Turns whose citations include a PRIVATE memory are surfaced under
 * the SAME redaction policy #253 landed for the memory browser: content-bearing
 * fields nulled + `redacted: true`. Every read here is audited (see
 * ADMIN_AUDIT_ACTIONS: conversation_list_view / conversation_detail_view).
 */

/** Cursor pagination for the operator conversation list. Cursor is opaque
 * (`<lastTurnAt>|<id>`), newest-active-thread first — mirrors the audit viewer. */
export const adminConversationListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().optional(),
});
export type AdminConversationListQuery = z.infer<typeof adminConversationListQuerySchema>;

/** One row in the operator conversation list — thread metadata + a turn count. */
export const adminConversationSummarySchema = z.object({
  id: uuid,
  userId: uuid,
  sessionId: uuid,
  title: z.string().nullable(),
  turnCount: z.number().int().nonnegative(),
  createdAt: isoDateTime,
  lastTurnAt: isoDateTime,
});
export type AdminConversationSummary = z.infer<typeof adminConversationSummarySchema>;

/** One cursor page of another user's conversations (newest-active first). */
export const adminConversationListResponseSchema = z.object({
  userId: uuid,
  conversations: z.array(adminConversationSummarySchema),
  nextCursor: z.string().nullable(),
});
export type AdminConversationListResponse = z.infer<typeof adminConversationListResponseSchema>;

/**
 * One turn in the operator transcript view. Assistant turns carry the memories
 * they cited and the §05.6 `confidenceBand`. A turn is `redacted` when any of
 * its cited memories is PRIVATE — its `content` is nulled and `redacted` set,
 * exactly as #253 fences private memory content for the operator. `citedMemories`
 * lists each cited id with its own redaction flag so the UI can link non-private
 * citations into the memory browser and label private ones without leaking them.
 */
export const adminConversationCitedMemorySchema = z.object({
  id: uuid,
  /** True when the cited memory is private — the UI labels it, never links content. */
  redacted: z.boolean(),
});
export type AdminConversationCitedMemory = z.infer<typeof adminConversationCitedMemorySchema>;

export const adminConversationTurnViewSchema = z.object({
  id: uuid,
  role: z.enum(['user', 'assistant']),
  /** null when redacted (a cited memory was private) — never the private content. */
  content: z.string().nullable(),
  /** True when content was fenced because a cited memory is private (§2.2 policy, #253). */
  redacted: z.boolean(),
  citedMemories: z.array(adminConversationCitedMemorySchema),
  confidenceBand: confidenceBandSchema.nullable(),
  createdAt: isoDateTime,
});
export type AdminConversationTurnView = z.infer<typeof adminConversationTurnViewSchema>;

/** A conversation + its turns (oldest-first), for the operator transcript view. */
export const adminConversationDetailSchema = z.object({
  id: uuid,
  userId: uuid,
  sessionId: uuid,
  title: z.string().nullable(),
  createdAt: isoDateTime,
  lastTurnAt: isoDateTime,
  turns: z.array(adminConversationTurnViewSchema),
});
export type AdminConversationDetail = z.infer<typeof adminConversationDetailSchema>;

/* ── Unified audit log — the viewer (#255, epic #90) ─────────────────────────
 * ONE append-only trail for every privileged action. All the ad-hoc audit
 * writers (#62 role_change/session_revoke, #253 memory_list_view/detail_view,
 * #262 operator_notify) route through the single `audit()` helper, which appends
 * to the one `admin_audit_log` table. This viewer is the superadmin-only read
 * side of that trail. The trail is structurally append-only: no repository
 * method updates or deletes a row, and the purge job does not touch it inside
 * the retention window.
 */

/** One row of the unified audit trail as surfaced to the operator viewer. */
export const auditLogEntrySchema = z.object({
  id: uuid,
  actorUserId: uuid,
  action: adminAuditActionSchema,
  /** The affected account, if the action targets one (null for broadcasts). */
  targetUserId: uuid.nullable(),
  /** Opaque reference to a non-user target (e.g. a memory id), if any. */
  targetRef: z.string().nullable(),
  /** Structured, action-specific context (old→new role, memory id, counts, …). */
  detail: z.record(z.string(), z.unknown()),
  createdAt: isoDateTime,
});
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

/**
 * Filters + cursor pagination for the audit viewer (#255). Reverse-chron
 * (newest first). `cursor` is the previous page's `nextCursor`; the optional
 * `actor`/`action`/`target` axes compose (AND) and are omitted when unset so
 * they apply no constraint.
 */
export const auditLogQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().optional(),
  actor: uuid.optional(),
  action: adminAuditActionSchema.optional(),
  target: uuid.optional(),
});
export type AuditLogQuery = z.infer<typeof auditLogQuerySchema>;

/** One cursor page of the unified audit trail (newest first). */
export const auditLogResponseSchema = z.object({
  entries: z.array(auditLogEntrySchema),
  nextCursor: z.string().nullable(),
});
export type AuditLogResponse = z.infer<typeof auditLogResponseSchema>;
