import type { Request, Response } from 'express';
import { ok } from '../../shared/http/respond.js';
import { adminService } from './admin.service.js';

export const adminController = {
  async stats(_req: Request, res: Response) {
    return ok(res, await adminService.getStats());
  },
  async health(_req: Request, res: Response) {
    return ok(res, await adminService.getHealth());
  },
};
