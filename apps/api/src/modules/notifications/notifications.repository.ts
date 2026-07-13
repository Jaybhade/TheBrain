import { and, desc, eq, inArray } from 'drizzle-orm';
import type {
  Notification,
  NotificationClass,
  NotificationFeedbackOutcome,
  NotificationTrigger,
} from '@thebrain/types';
import { db } from '../../db/client.js';
import {
  deviceTokens,
  notifications,
  topicFeedback,
  users,
  type DeviceTokenRow,
  type NotificationRow,
} from '../../db/schema.js';
import { INITIAL_TOPIC_FEEDBACK, type TopicFeedbackState } from './feedback.js';

/**
 * Postgres-backed notifications + device-token store (#9). Scoped by user on
 * every query, like the memory repository. Maps snake_case rows to the camelCase
 * `@thebrain/types` `Notification` contract (timestamps → ISO).
 */

function toNotification(row: NotificationRow): Notification {
  return {
    id: row.id,
    userId: row.userId,
    trigger: row.trigger as NotificationTrigger,
    title: row.title,
    body: row.body,
    memoryId: row.memoryId,
    deliverAt: row.deliverAt.toISOString(),
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    dismissedAt: row.dismissedAt ? row.dismissedAt.toISOString() : null,
    feedbackOutcome: (row.feedbackOutcome as NotificationFeedbackOutcome | null) ?? null,
    feedbackAt: row.feedbackAt ? row.feedbackAt.toISOString() : null,
    triageClass: (row.triageClass as NotificationClass | null) ?? null,
  };
}

class NotificationsRepository {
  /** Create a notification row (the INFORM surface). */
  async create(input: {
    userId: string;
    trigger: NotificationTrigger;
    title: string;
    body: string;
    memoryId: string | null;
    deliverAt: Date;
    /** The triage class the scorer assigned (#297); null when unclassified. */
    triageClass: NotificationClass | null;
  }): Promise<Notification> {
    const [row] = await db
      .insert(notifications)
      .values({
        userId: input.userId,
        trigger: input.trigger,
        title: input.title,
        body: input.body,
        memoryId: input.memoryId,
        deliverAt: input.deliverAt,
        triageClass: input.triageClass,
      })
      .returning();
    return toNotification(row!);
  }

  /**
   * Claim a delivery key (#114, ADR-0004). INSERT … ON CONFLICT (delivery_key)
   * DO NOTHING … RETURNING: the INSERT — not a check-then-insert — decides
   * ownership. Returns the created row when THIS call won the key (so the
   * pipeline sends the push), or `null` on a conflict (a duplicate key — the
   * caller is a no-op that sends nothing). Race-safe under concurrent pg-boss
   * retries: at most one INSERT can ever succeed for a given key.
   */
  async claim(input: {
    userId: string;
    deliveryKey: string;
    trigger: NotificationTrigger;
    title: string;
    body: string;
    memoryId: string | null;
    deliverAt: Date;
    /** The triage class the scorer assigned (#297); null when unclassified. */
    triageClass: NotificationClass | null;
  }): Promise<Notification | null> {
    const [row] = await db
      .insert(notifications)
      .values({
        userId: input.userId,
        deliveryKey: input.deliveryKey,
        trigger: input.trigger,
        title: input.title,
        body: input.body,
        memoryId: input.memoryId,
        deliverAt: input.deliverAt,
        triageClass: input.triageClass,
      })
      .onConflictDoNothing({ target: notifications.deliveryKey })
      .returning();
    return row ? toNotification(row) : null;
  }

  /** Mark a notification delivered (push sent). */
  async markDelivered(id: string, at: Date = new Date()): Promise<void> {
    await db.update(notifications).set({ deliveredAt: at }).where(eq(notifications.id, id));
  }

  /** Mark a notification dismissed by its owner. Returns the updated row or null. */
  async markDismissed(userId: string, id: string): Promise<Notification | null> {
    const [row] = await db
      .update(notifications)
      .set({ dismissedAt: new Date() })
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
      .returning();
    return row ? toNotification(row) : null;
  }

  /**
   * Record a feedback rating on a notification, owner-scoped (#258). Persists the
   * outcome + timestamp on the row so a 'glad' rating is countable for the #204
   * exit gate. Returns the updated row, or null when the notification is missing
   * or owned by another user (indistinguishable — invariant §2.1).
   */
  async recordFeedback(
    userId: string,
    id: string,
    outcome: NotificationFeedbackOutcome,
    at: Date = new Date(),
  ): Promise<Notification | null> {
    const [row] = await db
      .update(notifications)
      .set({ feedbackOutcome: outcome, feedbackAt: at })
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
      .returning();
    return row ? toNotification(row) : null;
  }

  /** A user's notifications, newest deliver time first. */
  async listByUser(userId: string, limit = 50): Promise<Notification[]> {
    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId))
      .orderBy(desc(notifications.deliverAt))
      .limit(limit);
    return rows.map(toNotification);
  }

  /**
   * Register (upsert) a device's Expo push token for a user. Re-registering the
   * same `(user, token)` pair refreshes `updatedAt` rather than duplicating.
   */
  async registerToken(userId: string, token: string, platform?: string): Promise<void> {
    await db
      .insert(deviceTokens)
      .values({ userId, token, platform: platform ?? null })
      .onConflictDoUpdate({
        target: [deviceTokens.userId, deviceTokens.token],
        set: { platform: platform ?? null, updatedAt: new Date() },
      });
  }

  /** Every registered device token for a user (delivery targets). */
  async tokensForUser(userId: string): Promise<DeviceTokenRow[]> {
    return db.select().from(deviceTokens).where(eq(deviceTokens.userId, userId));
  }

  /**
   * Every user's id, for an operator broadcast fan-out (#262). Admin-plane read
   * ACROSS all users by design — gated at the route (`requireRole('superadmin')`),
   * so no per-row userId predicate (mirrors `adminRepository.listUsers`). Bounded
   * by `limit` so a runaway broadcast can't scan an unbounded roster in one shot.
   */
  async allUserIds(limit = 10_000): Promise<string[]> {
    const rows = await db.select({ id: users.id }).from(users).limit(limit);
    return rows.map((r) => r.id);
  }

  /**
   * A user's IANA timezone for quiet-hours holding (#116). Falls back to 'UTC'
   * if the user is somehow missing (owner-scoped by id) — the column is
   * NOT NULL DEFAULT 'UTC', so a real row always carries a tz.
   */
  async tzForUser(userId: string): Promise<string> {
    const [row] = await db
      .select({ tz: users.tz })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row?.tz ?? 'UTC';
  }

  /**
   * A user's account lifecycle status for the delivery gate (#267). A
   * 'suspended' user receives no pushes (delivery.ts short-circuits on this).
   * Single-column, PK-indexed read. Falls back to 'active' if the user is
   * somehow missing (owner-scoped by id) so a missing row never silently
   * suppresses delivery for the normal path.
   */
  async statusForUser(userId: string): Promise<string> {
    const [row] = await db
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row?.status ?? 'active';
  }

  /**
   * The feedback state for one `(user, topic)`, or the neutral
   * {@link INITIAL_TOPIC_FEEDBACK} when the topic has no history yet (#120).
   */
  async getTopicFeedback(userId: string, topic: string): Promise<TopicFeedbackState> {
    const [row] = await db
      .select({
        multiplier: topicFeedback.multiplier,
        dismissalCount: topicFeedback.dismissalCount,
        muted: topicFeedback.muted,
      })
      .from(topicFeedback)
      .where(and(eq(topicFeedback.userId, userId), eq(topicFeedback.topic, topic)))
      .limit(1);
    return row ?? { ...INITIAL_TOPIC_FEEDBACK };
  }

  /** Upsert a topic's feedback state on the `(user, topic)` arbiter (#120). */
  async upsertTopicFeedback(userId: string, topic: string, state: TopicFeedbackState): Promise<void> {
    await db
      .insert(topicFeedback)
      .values({ userId, topic, ...state, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [topicFeedback.userId, topicFeedback.topic],
        set: { ...state, updatedAt: new Date() },
      });
  }

  /**
   * The effective triage multiplier for a memory across its `topics` (#120): the
   * MINIMUM multiplier among topics that have feedback (most-penalized wins, so a
   * single dismissed topic dampens the whole surfacing); 1 (neutral) when no topic
   * has history. Muted topics contribute their (floored) multiplier like any other.
   */
  async effectiveMultiplier(userId: string, topics: string[]): Promise<number> {
    if (!topics || topics.length === 0) return 1;
    const rows = await db
      .select({ multiplier: topicFeedback.multiplier })
      .from(topicFeedback)
      .where(and(eq(topicFeedback.userId, userId), inArray(topicFeedback.topic, topics)));
    if (rows.length === 0) return 1;
    return Math.min(...rows.map((r) => r.multiplier));
  }
}

export const notificationsRepository = new NotificationsRepository();
