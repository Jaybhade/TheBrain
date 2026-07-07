import { Router } from 'express';
import { z } from 'zod';
import {
  adminConversationListQuerySchema,
  adminMemoryListQuerySchema,
  adminUserListQuerySchema,
  auditLogQuerySchema,
  changeUserRoleRequestSchema,
  configPatchRequestSchema,
  flagKeySchema,
  flagUpsertRequestSchema,
  uuid,
} from '@thebrain/types';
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

// Cross-user memory browser (#253, epic #90) — the ONE sanctioned exception to
// user isolation (§2.1). SUPERADMIN-ONLY: the router-level guard above admits
// `admin`, so these routes carry their OWN `requireRole('superadmin')` — an
// `admin` (or plain `user`) gets 403 before the handler runs. Every read is
// audited in the service; private memories come back redacted (§2.2).
adminRouter.get(
  '/users/:id/memories',
  requireRole('superadmin'),
  validate({ params: z.object({ id: uuid }), query: adminMemoryListQuerySchema }),
  asyncHandler(adminController.listUserMemories),
);
adminRouter.get(
  '/users/:id/memories/:memoryId',
  requireRole('superadmin'),
  validate({ params: z.object({ id: uuid, memoryId: uuid }) }),
  asyncHandler(adminController.getUserMemory),
);

// Cross-user ask-conversation view (#266, epic #90) — the recall-quality
// debugging surface, READ-ONLY. Same sanctioned §2.1 exception as the memory
// browser above. SUPERADMIN-ONLY: the router-level guard admits `admin`, so
// these carry their OWN `requireRole('superadmin')` — an `admin` (or plain
// `user`) gets 403 before the handler runs. Every read is audited in the service
// (#255); turns citing a private memory come back redacted (§2.2, the #253 policy).
adminRouter.get(
  '/users/:id/conversations',
  requireRole('superadmin'),
  validate({ params: z.object({ id: uuid }), query: adminConversationListQuerySchema }),
  asyncHandler(adminController.listUserConversations),
);
adminRouter.get(
  '/users/:id/conversations/:conversationId',
  requireRole('superadmin'),
  validate({ params: z.object({ id: uuid, conversationId: uuid }) }),
  asyncHandler(adminController.getUserConversation),
);

// Unified audit log viewer (#255, epic #90). The ONE append-only trail of every
// privileged action, read-side. SUPERADMIN-ONLY (the router-level guard admits
// `admin`; this adds its own `requireRole('superadmin')`), cursor-paginated,
// reverse-chron, filterable by actor / action / target.
adminRouter.get(
  '/audit',
  requireRole('superadmin'),
  validate({ query: auditLogQuerySchema }),
  asyncHandler(adminController.listAudit),
);

// User lifecycle controls (#267, epic #90). Suspend an account (revoking all
// sessions + refresh tokens atomically, locking both auth gates, halting side
// effects) and reactivate it — data fully retained (§2.3). SUPERADMIN-ONLY: the
// router-level guard admits `admin`, so these carry their OWN
// `requireRole('superadmin')`. Both actions are audited (#255). Self-suspension
// is rejected in the service.
adminRouter.post(
  '/users/:id/suspend',
  requireRole('superadmin'),
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(adminController.suspendUser),
);
adminRouter.post(
  '/users/:id/reactivate',
  requireRole('superadmin'),
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(adminController.reactivateUser),
);

// DB-backed runtime config (#254, epic #90). Operator-tunable system knobs — a
// small allowlist (recall confidence bands, notification token bucket, default
// quiet-hours). SUPERADMIN-ONLY (the router-level guard admits `admin`; these add
// their own `requireRole('superadmin')`). GET lists every knob with its current
// value/default/last-changed-by; PATCH validates the value against the per-key
// zod schema and audits the before/after via the unified trail (#255). The body
// validate() checks `{ key, value }` shape; the service applies the per-key
// schema to `value` and 400s on a bad value.
adminRouter.get(
  '/config',
  requireRole('superadmin'),
  asyncHandler(adminController.listConfig),
);
adminRouter.patch(
  '/config',
  requireRole('superadmin'),
  validate({ body: configPatchRequestSchema }),
  asyncHandler(adminController.patchConfig),
);

// Feature flags + A/B experiments (#264, epic #90). Operator-managed boolean/variant
// flags with targeting (allowlist or % rollout via stable per-user bucketing) and
// exposure logging. SUPERADMIN-ONLY (the router-level guard admits `admin`; these add
// their own `requireRole('superadmin')`). GET lists every flag; PUT creates/updates
// one flag by key (validated body); DELETE removes one; GET /:key/exposures is the
// per-variant A/B readout. Every write audits a `flag_change` row via the trail (#255).
adminRouter.get('/flags', requireRole('superadmin'), asyncHandler(adminController.listFlags));
adminRouter.put(
  '/flags/:key',
  requireRole('superadmin'),
  validate({ params: z.object({ key: flagKeySchema }), body: flagUpsertRequestSchema }),
  asyncHandler(adminController.upsertFlag),
);
adminRouter.delete(
  '/flags/:key',
  requireRole('superadmin'),
  validate({ params: z.object({ key: flagKeySchema }) }),
  asyncHandler(adminController.deleteFlag),
);
adminRouter.get(
  '/flags/:key/exposures',
  requireRole('superadmin'),
  validate({ params: z.object({ key: flagKeySchema }) }),
  asyncHandler(adminController.flagExposures),
);
