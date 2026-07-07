import { z } from 'zod';
import { isoDateTime, uuid } from './common.js';

/**
 * Auth contracts — consumed by the API auth module and both clients.
 */

export const USER_ROLES = ['user', 'admin', 'superadmin'] as const;
export const userRoleSchema = z.enum(USER_ROLES);
export type UserRole = z.infer<typeof userRoleSchema>;

/** Public user shape — never includes secrets. */
export const userSchema = z.object({
  id: uuid,
  email: z.string().email(),
  displayName: z.string().min(1).max(80),
  role: userRoleSchema,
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
  /** Count of the user's memories (all statuses) — a usage signal for operators. */
  memoryCount: z.number().int().nonnegative(),
  createdAt: isoDateTime,
  /** Last time the user was issued a session (login/refresh); null if never since the column landed. */
  lastActiveAt: isoDateTime.nullable(),
});
export type AdminUserSummary = z.infer<typeof adminUserSummarySchema>;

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

/** The audited admin actions (#62) — every one writes an admin_audit_log row. */
export const ADMIN_AUDIT_ACTIONS = ['role_change', 'session_revoke', 'operator_notify'] as const;
export const adminAuditActionSchema = z.enum(ADMIN_AUDIT_ACTIONS);
export type AdminAuditAction = z.infer<typeof adminAuditActionSchema>;
