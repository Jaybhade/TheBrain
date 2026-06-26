import { Router } from 'express';
import { loginRequestSchema, refreshRequestSchema, registerRequestSchema } from '@thebrain/types';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { validate } from '../../shared/middleware/validate.js';
import { authController } from './auth.controller.js';
import { requireAuth } from './auth.middleware.js';

export const authRouter: Router = Router();

authRouter.post(
  '/register',
  validate({ body: registerRequestSchema }),
  asyncHandler(authController.register),
);

authRouter.post('/login', validate({ body: loginRequestSchema }), asyncHandler(authController.login));

authRouter.post(
  '/refresh',
  validate({ body: refreshRequestSchema }),
  asyncHandler(authController.refresh),
);

authRouter.post(
  '/logout',
  validate({ body: refreshRequestSchema }),
  asyncHandler(authController.logout),
);

authRouter.get('/me', requireAuth, asyncHandler(authController.me));
