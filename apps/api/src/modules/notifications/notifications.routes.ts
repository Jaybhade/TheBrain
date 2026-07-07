import { Router } from 'express';
import { z } from 'zod';
import {
  notificationFeedbackRequestSchema,
  operatorSendRequestSchema,
  registerTokenRequestSchema,
} from '@thebrain/types';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { validate } from '../../shared/middleware/validate.js';
import { requireAuth, requireRole } from '../auth/index.js';
import { notificationsController } from './notifications.controller.js';

export const notificationsRouter: Router = Router();

// Every notifications route is owner-scoped — auth first.
notificationsRouter.use(requireAuth);

notificationsRouter.post(
  '/register-token',
  validate({ body: registerTokenRequestSchema }),
  asyncHandler(notificationsController.registerToken),
);

// Operator-composed send (#262, epic #90). Superadmin-only — send to one user
// or broadcast to all, through the same policy-governed delivery pipeline. The
// requireRole guard runs after the router-level requireAuth above.
notificationsRouter.post(
  '/operator/send',
  requireRole('superadmin'),
  validate({ body: operatorSendRequestSchema }),
  asyncHandler(notificationsController.operatorSend),
);

notificationsRouter.get('/', asyncHandler(notificationsController.list));

notificationsRouter.post(
  '/:id/dismiss',
  validate({ params: z.object({ id: z.uuid() }) }),
  asyncHandler(notificationsController.dismiss),
);

notificationsRouter.post(
  '/:id/feedback',
  validate({ params: z.object({ id: z.uuid() }), body: notificationFeedbackRequestSchema }),
  asyncHandler(notificationsController.feedback),
);
