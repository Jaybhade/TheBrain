import { z } from 'zod';
import { isoDateTime, uuid } from './common.js';
import { captureSourceSchema, memorySchema, memorySummarySchema, memoryTypeSchema } from './memory.js';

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

/* ── IMPORT — bulk-ingest existing notes (#63) ───────────────────────────── */

/** The largest number of items one import request may carry. */
export const IMPORT_MAX_ITEMS = 500;

/** One item in a bulk import. `text` must be non-empty; the rest are optional. */
export const importItemSchema = z.object({
  text: z.string(),
  createdAt: isoDateTime.optional(),
  tags: z.array(z.string()).optional(),
  type: memoryTypeSchema.optional(),
});
export type ImportItem = z.infer<typeof importItemSchema>;

/** The import request: a JSON array of items, capped at IMPORT_MAX_ITEMS. */
export const importRequestSchema = z.array(importItemSchema).min(1).max(IMPORT_MAX_ITEMS);
export type ImportRequest = z.infer<typeof importRequestSchema>;

/** A per-item rejection (partial success is allowed — valid items still import). */
export const importItemErrorSchema = z.object({
  /** The item's index in the submitted array. */
  index: z.number().int().nonnegative(),
  error: z.string(),
});
export type ImportItemError = z.infer<typeof importItemErrorSchema>;

/** The import response — partial success, with the batch id for status polling. */
export const importResponseSchema = z.object({
  /** Poll `GET /memory/import/status/:batchId` for encode progress. */
  batchId: uuid,
  accepted: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  /** The ids of the accepted (newly-created or already-existing) memories. */
  ids: z.array(uuid),
  /** One entry per rejected item (e.g. empty text). */
  errors: z.array(importItemErrorSchema),
});
export type ImportResponse = z.infer<typeof importResponseSchema>;

/** Encode progress for one import batch. */
export const importStatusResponseSchema = z.object({
  batchId: uuid,
  accepted: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  /** Counts of the batch's persisted memories by encode state. */
  pending: z.number().int().nonnegative(),
  encoding: z.number().int().nonnegative(),
  encoded: z.number().int().nonnegative(),
});
export type ImportStatusResponse = z.infer<typeof importStatusResponseSchema>;

/* ── REMEMBER — file it by heat (the encode pipeline result) ─────────────── */
export const rememberResultSchema = z.object({
  memory: memorySchema,
});
export type RememberResult = z.infer<typeof rememberResultSchema>;

/* ── INFORM — surface proactively (the notification the user can't ask for) ─ */
export const NOTIFICATION_TRIGGERS = ['time', 'place', 'pattern', 'insight'] as const;
export const notificationTriggerSchema = z.enum(NOTIFICATION_TRIGGERS);
export type NotificationTrigger = z.infer<typeof notificationTriggerSchema>;

/**
 * The triage CLASS the scorer assigns a notification (ADR-0004 §Decision):
 * INTERRUPT (push now) · TIMELY (push soon) · DIGEST (batch) · SILENT (drop).
 * The class is the INPUT the delivery gate acts on — the triage scorer (#115)
 * populates it; quiet-hours (#116) holds every non-INTERRUPT class.
 */
export const NOTIFICATION_CLASSES = ['INTERRUPT', 'TIMELY', 'DIGEST', 'SILENT'] as const;
export const notificationClassSchema = z.enum(NOTIFICATION_CLASSES);
export type NotificationClass = z.infer<typeof notificationClassSchema>;

/**
 * A rating the user gives a surfaced notification from the in-app inform feed
 * (#258). `engaged` = acted on it, `glad` = "glad it told me" (the #204 exit-gate
 * rating event), `not-useful` = a thumbs-down, `snoozed` = "remind me later" — a
 * re-defer, NOT a rejection (§07.7, #300). Both `glad` and `engaged` map onto the
 * #120 feedback loop's ENGAGED signal; `not-useful` maps onto DISMISSED; `snoozed`
 * is its own neutral/positive signal that re-arms one morning-slot re-delivery and
 * never counts against the dismissal gate.
 */
export const NOTIFICATION_FEEDBACK_OUTCOMES = ['engaged', 'glad', 'not-useful', 'snoozed'] as const;
export const notificationFeedbackOutcomeSchema = z.enum(NOTIFICATION_FEEDBACK_OUTCOMES);
export type NotificationFeedbackOutcome = z.infer<typeof notificationFeedbackOutcomeSchema>;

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
  feedbackOutcome: notificationFeedbackOutcomeSchema.nullable().default(null),
  feedbackAt: isoDateTime.nullable().default(null),
  // The triage class the scorer assigned (#297). Nullable so a legacy row that
  // pre-dates the column (persisted NULL) maps to `null`.
  triageClass: notificationClassSchema.nullable().default(null),
});
export type Notification = z.infer<typeof notificationSchema>;

/** Body for POST /notifications/:id/feedback (#258) — the rating the user gave. */
export const notificationFeedbackRequestSchema = z.object({
  outcome: notificationFeedbackOutcomeSchema,
});
export type NotificationFeedbackRequest = z.infer<typeof notificationFeedbackRequestSchema>;

/** Register a device's Expo push token so reminders can be delivered (#9). */
export const registerTokenRequestSchema = z.object({
  /** The Expo push token, e.g. "ExponentPushToken[xxxxxxxx]". */
  token: z.string().min(1),
  /** Optional platform hint ("ios" | "android" | …) for diagnostics. */
  platform: z.string().optional(),
});
export type RegisterTokenRequest = z.infer<typeof registerTokenRequestSchema>;

/**
 * Operator-composed notification (#262, epic #90, ADR-0004 §07). A superadmin
 * composes a notification and either sends it to ONE user (`kind: 'user'`) or
 * BROADCASTS it to every user (`kind: 'broadcast'`). It flows through the SAME
 * policy-governed delivery pipeline as everything else (quiet hours + token
 * bucket), never around it. `target` is a discriminated union so a `user` send
 * carries a `userId` and a broadcast carries none.
 */
export const operatorSendTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: uuid }),
  z.object({ kind: z.literal('broadcast') }),
]);
export type OperatorSendTarget = z.infer<typeof operatorSendTargetSchema>;

export const operatorSendRequestSchema = z.object({
  target: operatorSendTargetSchema,
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(2000),
});
export type OperatorSendRequest = z.infer<typeof operatorSendRequestSchema>;

/** The result of an operator send: how many recipients it reached. */
export const operatorSendResponseSchema = z.object({
  /** `'user'` for a single-recipient send, `'broadcast'` for a fan-out. */
  target: z.enum(['user', 'broadcast']),
  /** The operator-send batch id (also the delivery-key stem). */
  batchId: uuid,
  /** Number of recipients the notification was routed to. */
  recipients: z.number().int().nonnegative(),
});
export type OperatorSendResponse = z.infer<typeof operatorSendResponseSchema>;

/* ── ASK — query the past, with citations to your own memories ───────────── */

/**
 * One turn of prior conversation, sent so Recall can answer follow-ups in
 * context (#55). `role` is the speaker; `content` is the text. The server only
 * uses the last few turns and trims to a token budget — this is context for the
 * LLM, never a source of citations (those still come ONLY from retrieved
 * memories, § 13.5).
 */
export const conversationTurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(4000),
});
export type ConversationTurn = z.infer<typeof conversationTurnSchema>;

export const askRequestSchema = z.object({
  query: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(50).default(8),
  /**
   * Optional multi-turn context (#55). The server trims to the last N turns
   * within a token budget; the `.max(50)` here is just an abuse guard. Optional
   * so existing callers that omit it are unaffected.
   */
  conversationHistory: z.array(conversationTurnSchema).max(50).optional(),
  /**
   * Optional client-generated conversation/session id (#206, §05.9). When present,
   * the server may reuse a short-lived working set across follow-up asks in the
   * same session (a latency optimization — recall is correct without it). Omitting
   * it simply disables the cache for that call.
   */
  sessionId: uuid.optional(),
});
export type AskRequest = z.infer<typeof askRequestSchema>;

/* ── PERSISTED CONVERSATIONS (#265, §05.9 follow-on) ─────────────────────── */

/**
 * A confidence band recorded on a persisted assistant turn (§05.6). Mirrors the
 * three recall outcomes; `null` on a turn predating the field or a non-answer.
 */
export const confidenceBandSchema = z.enum(['answer', 'hedge_clarify', 'miss']);
export type ConfidenceBand = z.infer<typeof confidenceBandSchema>;

/**
 * A durable conversation thread (#265). Owned by the user and correlated by the
 * ask-request `sessionId` (#206) — not a second id. `title` is optional (unset
 * until a titling pass runs); `lastTurnAt` orders threads newest-first.
 */
export const conversationSchema = z.object({
  id: uuid,
  userId: uuid,
  sessionId: uuid,
  title: z.string().nullable(),
  createdAt: isoDateTime,
  lastTurnAt: isoDateTime,
});
export type Conversation = z.infer<typeof conversationSchema>;

/**
 * A persisted turn in a conversation (#265). `role` is the speaker; assistant
 * turns carry the `citedMemoryIds` that grounded the answer and the §05.6
 * `confidenceBand`. Cited ids may dangle (point at tombstoned memories) — the
 * store tolerates this rather than cascading (like #259).
 */
export const persistedConversationTurnSchema = z.object({
  id: uuid,
  conversationId: uuid,
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  citedMemoryIds: z.array(uuid),
  confidenceBand: confidenceBandSchema.nullable(),
  createdAt: isoDateTime,
});
export type PersistedConversationTurn = z.infer<typeof persistedConversationTurnSchema>;

/** A conversation plus its turns, oldest-first (the detail endpoint payload). */
export const conversationDetailSchema = conversationSchema.extend({
  turns: z.array(persistedConversationTurnSchema),
});
export type ConversationDetail = z.infer<typeof conversationDetailSchema>;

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
