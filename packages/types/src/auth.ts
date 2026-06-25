import { z } from 'zod';
import { isoDateTime, uuid } from './common.js';

/**
 * Auth contracts — consumed by the API auth module and both clients.
 */

export const USER_ROLES = ['user', 'admin'] as const;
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
