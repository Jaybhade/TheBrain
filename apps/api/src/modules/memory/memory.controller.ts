import type { Request, Response } from 'express';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { memoryService } from './memory.service.js';

function userId(req: Request): string {
  if (!req.user) throw ApiError.unauthorized();
  return req.user.sub;
}

export const memoryController = {
  async capture(req: Request, res: Response) {
    const result = await memoryService.capture(userId(req), req.body);
    return ok(res, result, 202);
  },

  async list(req: Request, res: Response) {
    const items = await memoryService.list(userId(req), req.query.limit as unknown as number);
    return ok(res, { items, nextCursor: null });
  },

  async ask(req: Request, res: Response) {
    const result = await memoryService.ask(userId(req), req.body);
    return ok(res, result);
  },
};
