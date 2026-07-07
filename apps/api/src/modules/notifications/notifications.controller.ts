import type { Request, Response } from 'express';
import type { NotificationFeedbackRequest, OperatorSendRequest } from '@thebrain/types';
import { KNOWN_FLAG_KEYS } from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { flagsService } from '../../platform/flags/index.js';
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
   * The ONE real feature-flag consumer wired for #264 (issue step 6): evaluate the
   * `inform.feedbackCopy` A/B for the caller and return the assigned variant so the
   * client renders the matching feedback-prompt copy. Evaluating here also LOGS the
   * user's first exposure (fire-and-forget, off the response path), which is what
   * makes the A/B readable in `/admin/stats`. `evaluate` is pure + on-box (no LLM,
   * no third-party) so the privacy fence (§2.2) is not implicated.
   */
  async list(req: Request, res: Response) {
    const uid = userId(req);
    const [items, feedbackCopy] = await Promise.all([
      notificationsRepository.listByUser(uid),
      flagsService.evaluate(uid, KNOWN_FLAG_KEYS.informFeedbackCopy),
    ]);
    // A boolean/OFF result → 'control'; a variant flag → its label.
    const feedbackCopyVariant = feedbackCopy.variant ?? 'control';
    return ok(res, { items, feedbackCopyVariant });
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
