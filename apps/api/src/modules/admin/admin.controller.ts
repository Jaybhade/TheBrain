import type { Request, Response } from 'express';
import type {
  AdminConversationListQuery,
  AdminMemoryListQuery,
  AdminUserListQuery,
  AuditLogQuery,
  ChangeUserRoleRequest,
  ConfigPatchRequest,
  FlagUpsertRequest,
} from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { adminService } from './admin.service.js';
import { adminMemoryService } from './admin-memory.service.js';
import { adminConversationService } from './admin-conversation.service.js';
import { auditService } from './audit.service.js';

/** The authenticated admin performing the action (route is behind requireRole('admin')). */
function actorId(req: Request): string {
  if (!req.user) throw ApiError.unauthorized();
  return req.user.sub;
}

export const adminController = {
  async stats(_req: Request, res: Response) {
    return ok(res, await adminService.getStats());
  },
  async health(_req: Request, res: Response) {
    return ok(res, await adminService.getHealth());
  },

  /** GET /admin/users — paginated operator user list (#62). */
  async listUsers(req: Request, res: Response) {
    // `validate({ query })` has already coerced + defaulted page/limit.
    const query = req.query as unknown as AdminUserListQuery;
    return ok(res, await adminService.listUsers(query));
  },

  /** PATCH /admin/users/:id/role — change a user's role, audited (#62). */
  async changeUserRole(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    const { role } = req.body as ChangeUserRoleRequest;
    return ok(res, await adminService.changeUserRole(actorId(req), id, role));
  },

  /** DELETE /admin/users/:id/sessions — revoke all of a user's sessions, audited (#62). */
  async revokeUserSessions(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    return ok(res, await adminService.revokeUserSessions(actorId(req), id));
  },

  /**
   * GET /admin/users/:id/memories — SUPERADMIN cross-user memory browser (#253),
   * audited. The route is behind requireRole('superadmin'); `actorId` is the
   * operator, `:id` the target whose memories are read. Private memories come
   * back redacted (fence, §2.2).
   */
  async listUserMemories(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    const query = req.query as unknown as AdminMemoryListQuery;
    return ok(res, await adminMemoryService.listUserMemories(actorId(req), id, query));
  },

  /**
   * GET /admin/users/:id/memories/:memoryId — SUPERADMIN cross-user memory
   * detail (#253), audited. 404 when the memory does not belong to `:id`.
   */
  async getUserMemory(req: Request, res: Response) {
    const { id, memoryId } = req.params as unknown as { id: string; memoryId: string };
    return ok(res, await adminMemoryService.getUserMemory(actorId(req), id, memoryId));
  },

  /**
   * GET /admin/users/:id/conversations — SUPERADMIN cross-user ask-conversation
   * list (#266), audited. Behind requireRole('superadmin'); `actorId` is the
   * operator, `:id` the target whose conversations are read. Cursor-paginated.
   */
  async listUserConversations(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    const query = req.query as unknown as AdminConversationListQuery;
    return ok(res, await adminConversationService.listUserConversations(actorId(req), id, query));
  },

  /**
   * GET /admin/users/:id/conversations/:conversationId — SUPERADMIN cross-user
   * ask-conversation transcript (#266), audited. 404 when the conversation does
   * not belong to `:id`. Turns citing a private memory come back redacted (§2.2).
   */
  async getUserConversation(req: Request, res: Response) {
    const { id, conversationId } = req.params as unknown as { id: string; conversationId: string };
    return ok(res, await adminConversationService.getUserConversation(actorId(req), id, conversationId));
  },

  /**
   * GET /admin/audit — SUPERADMIN unified audit-log viewer (#255). Behind
   * requireRole('superadmin'); `validate({ query })` has coerced limit and
   * defaulted it. Reverse-chron, cursor-paginated, filterable by actor/action/
   * target.
   */
  async listAudit(req: Request, res: Response) {
    const query = req.query as unknown as AuditLogQuery;
    return ok(res, await auditService.list(query));
  },

  /**
   * POST /admin/users/:id/suspend — SUPERADMIN suspend an account (#267),
   * audited. Behind requireRole('superadmin'); `actorId` is the operator, `:id`
   * the target. Self-suspension is rejected (400) in the service.
   */
  async suspendUser(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    return ok(res, await adminService.suspendUser(actorId(req), id));
  },

  /**
   * POST /admin/users/:id/reactivate — SUPERADMIN reactivate an account (#267),
   * audited. Behind requireRole('superadmin').
   */
  async reactivateUser(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    return ok(res, await adminService.reactivateUser(actorId(req), id));
  },

  /**
   * GET /admin/config — SUPERADMIN runtime-config list (#254). Behind
   * requireRole('superadmin'). Returns every allowlisted knob with its current
   * value, code default, override state, and last-changed provenance.
   */
  async listConfig(_req: Request, res: Response) {
    return ok(res, { entries: await adminService.listConfig() });
  },

  /**
   * PATCH /admin/config — SUPERADMIN runtime-config change (#254), audited. The
   * `{ key, value }` shape is already validated; the service applies the per-key
   * zod schema to `value` (400 on a bad value) and writes a `config_change`
   * audit row with the before/after.
   */
  async patchConfig(req: Request, res: Response) {
    const { key, value } = req.body as ConfigPatchRequest;
    return ok(res, await adminService.setConfig(actorId(req), key, value));
  },

  /**
   * GET /admin/flags — SUPERADMIN feature-flag list (#264). Behind
   * requireRole('superadmin'). Every flag with its kill switch, rollout %,
   * variants, allowlist, and last-changed provenance.
   */
  async listFlags(_req: Request, res: Response) {
    return ok(res, { flags: await adminService.listFlags() });
  },

  /**
   * PUT /admin/flags/:key — SUPERADMIN create/update one feature flag (#264),
   * audited. `:key` comes from the (validated) path; the body carries the mutable
   * fields (already validated against `flagUpsertRequestSchema`). Writes a
   * `flag_change` audit row with the before/after.
   */
  async upsertFlag(req: Request, res: Response) {
    const { key } = req.params as unknown as { key: string };
    const body = req.body as FlagUpsertRequest;
    return ok(res, await adminService.upsertFlag(actorId(req), key, body));
  },

  /**
   * DELETE /admin/flags/:key — SUPERADMIN delete one feature flag (#264), audited.
   * 404 when the flag doesn't exist. The exposure log is retained.
   */
  async deleteFlag(req: Request, res: Response) {
    const { key } = req.params as unknown as { key: string };
    return ok(res, await adminService.deleteFlag(actorId(req), key));
  },

  /**
   * GET /admin/flags/:key/exposures — SUPERADMIN per-variant exposure counts for
   * one flag (#264 readout). The A/B split, distinct users per variant.
   */
  async flagExposures(req: Request, res: Response) {
    const { key } = req.params as unknown as { key: string };
    return ok(res, await adminService.flagExposureStats(key));
  },
};
