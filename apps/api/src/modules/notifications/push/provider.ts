/**
 * Push delivery seam (#9). The reminders worker hands a notification off to the
 * active provider when a reminder fires. Providers are tiny and dependency-free
 * (global `fetch`); the factory picks the real Expo sender when push is enabled,
 * else a deterministic fake so dev/CI/tests assert delivery without network.
 */

/** The payload delivered to a device. */
export interface PushMessage {
  title: string;
  body: string;
  /** Arbitrary data the client receives with the notification (e.g. memoryId). */
  data?: Record<string, unknown>;
}

/** The outcome of a single push send. */
export interface PushResult {
  ok: boolean;
  /** Provider-specific receipt/ticket id, when available. */
  id?: string;
  error?: string;
}

export interface PushSender {
  /** Send one push to a single device token. Must never throw — return ok:false. */
  send(token: string, message: PushMessage): Promise<PushResult>;
}
