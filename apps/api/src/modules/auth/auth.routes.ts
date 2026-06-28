import { Router } from 'express';
import { loginRequestSchema, registerRequestSchema } from '@thebrain/types';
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

// No body validation: the refresh token may arrive via the httpOnly cookie
// (browser admin, #51) with an empty body, OR via the JSON body (mobile). The
// controller resolves cookie-or-body and 401s when neither is present.
authRouter.post('/refresh', asyncHandler(authController.refresh));

authRouter.post('/logout', asyncHandler(authController.logout));

authRouter.get('/me', requireAuth, asyncHandler(authController.me));
