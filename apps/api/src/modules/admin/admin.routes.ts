import { Router } from 'express';
import { z } from 'zod';
import { adminUserListQuerySchema, changeUserRoleRequestSchema, uuid } from '@thebrain/types';
import { requireAuth, requireRole } from '../auth/index.js';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { validate } from '../../shared/middleware/validate.js';
import { adminController } from './admin.controller.js';

export const adminRouter: Router = Router();
// Every admin route requires a valid session AND the admin role — a non-admin
// caller gets 403 (requireRole) before any handler runs (#62 AC).
adminRouter.use(requireAuth);
adminRouter.use(requireRole('admin'));

adminRouter.get('/stats', asyncHandler(adminController.stats));
adminRouter.get('/health', asyncHandler(adminController.health));

// User management (#62). Owner isolation does not apply here — this is the admin
// plane, gated by the role guard above.
adminRouter.get('/users', validate({ query: adminUserListQuerySchema }), asyncHandler(adminController.listUsers));
adminRouter.patch(
  '/users/:id/role',
  validate({ params: z.object({ id: uuid }), body: changeUserRoleRequestSchema }),
  asyncHandler(adminController.changeUserRole),
);
adminRouter.delete(
  '/users/:id/sessions',
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(adminController.revokeUserSessions),
);
