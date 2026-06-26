import { Router } from 'express';
import { requireAuth, requireRole } from '../auth/index.js';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { adminController } from './admin.controller.js';

export const adminRouter: Router = Router();
adminRouter.use(requireAuth);
adminRouter.use(requireRole('admin'));
adminRouter.get('/stats', asyncHandler(adminController.stats));
adminRouter.get('/health', asyncHandler(adminController.health));
