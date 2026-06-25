import { Router } from 'express';
import { askRequestSchema, captureRequestSchema, paginationQuerySchema } from '@thebrain/types';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { validate } from '../../shared/middleware/validate.js';
import { requireAuth } from '../auth/index.js';
import { memoryController } from './memory.controller.js';

export const memoryRouter: Router = Router();

// Every memory route is owner-scoped — auth first.
memoryRouter.use(requireAuth);

memoryRouter.post(
  '/capture',
  validate({ body: captureRequestSchema }),
  asyncHandler(memoryController.capture),
);

memoryRouter.get(
  '/',
  validate({ query: paginationQuerySchema }),
  asyncHandler(memoryController.list),
);

memoryRouter.post('/ask', validate({ body: askRequestSchema }), asyncHandler(memoryController.ask));
