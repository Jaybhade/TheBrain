import type { Request, Response } from 'express';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { authService } from './auth.service.js';

export const authController = {
  async register(req: Request, res: Response) {
    const result = await authService.register(req.body);
    return ok(res, result, 201);
  },

  async login(req: Request, res: Response) {
    const result = await authService.login(req.body);
    return ok(res, result);
  },

  async refresh(req: Request, res: Response) {
    const result = await authService.refresh(req.body.refreshToken);
    return ok(res, result);
  },

  async logout(req: Request, res: Response) {
    await authService.logout(req.body.refreshToken);
    return ok(res, { success: true });
  },

  async me(req: Request, res: Response) {
    if (!req.user) throw ApiError.unauthorized();
    const user = await authService.me(req.user.sub);
    return ok(res, user);
  },
};
