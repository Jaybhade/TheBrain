import type { Request, Response } from 'express';
import type { NotificationFeedbackRequest, OperatorSendRequest } from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { recordNotificationFeedback } from './feedback-service.js';
import { notificationsRepository } from './notifications.repository.js';
import { sendOperatorNotification } from './operator-send.js';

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

  /**
   * GET /notifications — the caller's notifications, newest deliver-time first.
   *
   * Note: this endpoint deliberately does NOT gate its behaviour behind a feature
   * flag. The inform-feed feedback copy ships directly for everyone. (The #264
   * feature-flag infrastructure still exists for operator rollout/kill-switch use,
   * but no product feature is hidden behind a flag.)
   */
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

  /**
   * POST /notifications/:id/feedback — rate a surfaced notification from the
   * in-app feed (#258). Persists the rating and feeds the #120 loop.
   */
  async feedback(req: Request, res: Response) {
    const id = req.params.id as string;
    const { outcome } = req.body as NotificationFeedbackRequest;
    const result = await recordNotificationFeedback(userId(req), id, outcome);
    if (!result) throw ApiError.notFound('Notification not found');
    return ok(res, result);
  },

  /**
   * POST /notifications/operator/send — a superadmin composes a notification and
   * sends it to one user or broadcasts it to all (#262, epic #90). The route is
   * guarded by `requireRole('superadmin')`; here we just unwrap the actor and
   * hand off to the service, which routes through the delivery pipeline + audits.
   */
  async operatorSend(req: Request, res: Response) {
    const body = req.body as OperatorSendRequest;
    const result = await sendOperatorNotification(userId(req), body);
    return ok(res, result, 202);
  },
};
