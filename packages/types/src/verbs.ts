import { z } from 'zod';
import { isoDateTime, uuid } from './common.js';
import { captureSourceSchema, memorySchema, memorySummarySchema } from './memory.js';

/**
 * The four product verbs — the entire UX contract (deep-dive § 01):
 *   capture · remember · inform · ask
 * Each verb is a different path through the same memory substrate.
 */

/* ── CAPTURE — drop a thought, ACK'd in <100ms, processed async ──────────── */
export const captureRequestSchema = z.object({
  text: z.string().min(1),
  source: captureSourceSchema.default('text'),
  /** Client-generated idempotency key so retries never double-write. */
  idempotencyKey: uuid,
  capturedAt: isoDateTime.optional(),
  /** When true, this memory is never sent to a third-party model (§ 13.7). */
  isPrivate: z.boolean().default(false),
});
export type CaptureRequest = z.infer<typeof captureRequestSchema>;

export const captureResponseSchema = z.object({
  /** The durable log id assigned on ACK — encode runs afterwards. */
  memoryId: uuid,
  accepted: z.literal(true),
});
export type CaptureResponse = z.infer<typeof captureResponseSchema>;

/* ── REMEMBER — file it by heat (the encode pipeline result) ─────────────── */
export const rememberResultSchema = z.object({
  memory: memorySchema,
});
export type RememberResult = z.infer<typeof rememberResultSchema>;

/* ── INFORM — surface proactively (the notification the user can't ask for) ─ */
export const NOTIFICATION_TRIGGERS = ['time', 'place', 'pattern', 'insight'] as const;
export const notificationTriggerSchema = z.enum(NOTIFICATION_TRIGGERS);
export type NotificationTrigger = z.infer<typeof notificationTriggerSchema>;

export const notificationSchema = z.object({
  id: uuid,
  userId: uuid,
  trigger: notificationTriggerSchema,
  title: z.string(),
  body: z.string(),
  memoryId: uuid.nullable().default(null),
  deliverAt: isoDateTime,
  deliveredAt: isoDateTime.nullable().default(null),
  dismissedAt: isoDateTime.nullable().default(null),
});
export type Notification = z.infer<typeof notificationSchema>;

/** Register a device's Expo push token so reminders can be delivered (#9). */
export const registerTokenRequestSchema = z.object({
  /** The Expo push token, e.g. "ExponentPushToken[xxxxxxxx]". */
  token: z.string().min(1),
  /** Optional platform hint ("ios" | "android" | …) for diagnostics. */
  platform: z.string().optional(),
});
export type RegisterTokenRequest = z.infer<typeof registerTokenRequestSchema>;

/* ── ASK — query the past, with citations to your own memories ───────────── */
export const askRequestSchema = z.object({
  query: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(50).default(8),
});
export type AskRequest = z.infer<typeof askRequestSchema>;

/** A retrieved memory plus why it surfaced. */
export const citationSchema = z.object({
  memory: memorySummarySchema,
  score: z.number(),
});
export type Citation = z.infer<typeof citationSchema>;

export const askResponseSchema = z.object({
  answer: z.string(),
  /** Calibrated confidence in [0, 1]. */
  confidence: z.number().min(0).max(1),
  citations: z.array(citationSchema),
});
export type AskResponse = z.infer<typeof askResponseSchema>;
