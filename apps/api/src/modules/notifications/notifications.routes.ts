import { Router } from 'express';
import { z } from 'zod';
import { notificationFeedbackRequestSchema, registerTokenRequestSchema } from '@thebrain/types';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { validate } from '../../shared/middleware/validate.js';
import { requireAuth } from '../auth/index.js';
import { notificationsController } from './notifications.controller.js';

export const notificationsRouter: Router = Router();

// Every notifications route is owner-scoped — auth first.
notificationsRouter.use(requireAuth);

notificationsRouter.post(
  '/register-token',
  validate({ body: registerTokenRequestSchema }),
  asyncHandler(notificationsController.registerToken),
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
