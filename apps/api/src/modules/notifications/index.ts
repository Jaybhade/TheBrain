import type { AppModule } from '../../shared/module.js';
import { notificationsRouter } from './notifications.routes.js';

export const notificationsModule: AppModule = {
  name: 'notifications',
  basePath: '/notifications',
  router: notificationsRouter,
};

export { startRemindersWorker, scheduleReminder } from './reminders-queue.js';
export { startDigestWorker } from './digest-flush-queue.js';
export { triage, triageScore, classifyScore } from './triage.js';
export {
  reduceTopicFeedback,
  applySalienceDelta,
  type FeedbackOutcome,
  type TopicFeedbackState,
} from './feedback.js';
export {
  recordNotificationOutcome,
  recordNotificationFeedback,
  loopOutcomeFor,
  type OutcomeResult,
  type FeedbackResult,
} from './feedback-service.js';
export {
  startDeadlineRampWorker,
  armDeadlineRamp,
  cancelDeadlineRamp,
  plannedLeads,
  urgencyForLeadMs,
} from './deadline-ramp.js';
