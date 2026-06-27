import type { Request, Response } from 'express';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { notificationsRepository } from './notifications.repository.js';

function userId(req: Request): string {
  if (!req.user) throw ApiError.unauthorized();
  return req.user.sub;
}

export const notificationsController = {
  /** POST /notifications/register-token — store the caller's Expo push token. */
  async registerToken(req: Request, res: Response) {
    const { token, platform } = req.body as { token: string; platform?: string };
    await notificationsRepository.registerToken(userId(req), token, platform);
    return ok(res, { registered: true }, 201);
  },

  /** GET /notifications — the caller's notifications, newest deliver-time first. */
  async list(req: Request, res: Response) {
    const items = await notificationsRepository.listByUser(userId(req));
    return ok(res, { items });
  },

  /** POST /notifications/:id/dismiss — mark a notification dismissed. */
  async dismiss(req: Request, res: Response) {
    const id = req.params.id as string;
    const updated = await notificationsRepository.markDismissed(userId(req), id);
    if (!updated) throw ApiError.notFound('Notification not found');
    return ok(res, updated);
  },
};
