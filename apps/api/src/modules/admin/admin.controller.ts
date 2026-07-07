import type { Request, Response } from 'express';
import type { AdminUserListQuery, ChangeUserRoleRequest } from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { adminService } from './admin.service.js';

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
};
