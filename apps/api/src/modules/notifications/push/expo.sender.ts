import { logger } from '../../../shared/logger.js';
import type { PushMessage, PushResult, PushSender } from './provider.js';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

/**
 * Real Expo Push delivery (#9). POSTs a single message to the Expo push service,
 * which fans it out to APNs/FCM. Dependency-free: uses global `fetch`. An access
 * token is optional for Expo but supported (enhanced security / rate limits).
 *
 * Never throws: a network/HTTP error is logged and returned as `{ ok: false }`
 * so a failed push does not crash the reminders worker (the notification row is
 * still created; delivery can be retried later).
 */
export class ExpoPushSender implements PushSender {
  constructor(private readonly accessToken?: string) {}

  async send(token: string, message: PushMessage): Promise<PushResult> {
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
        },
        body: JSON.stringify({
          to: token,
          title: message.title,
          body: message.body,
          data: message.data ?? {},
          sound: 'default',
        }),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        logger.warn({ status: res.status, text }, 'expo push send failed');
        return { ok: false, error: `HTTP ${res.status}` };
      }

      // Expo returns { data: { status: 'ok' | 'error', id, message? } }.
      const json = (await res.json()) as {
        data?: { status?: string; id?: string; message?: string };
      };
      const ticket = json.data;
      if (ticket?.status === 'ok') {
        return { ok: true, id: ticket.id };
      }
      logger.warn({ ticket }, 'expo push ticket reported error');
      return { ok: false, error: ticket?.message ?? 'expo push error' };
    } catch (error) {
      logger.warn({ err: error }, 'expo push send threw');
      return { ok: false, error: error instanceof Error ? error.message : 'unknown' };
    }
  }
}
