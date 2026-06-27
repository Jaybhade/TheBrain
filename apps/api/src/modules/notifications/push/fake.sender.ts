import type { PushMessage, PushResult, PushSender } from './provider.js';

/** One recorded send, kept in-process for tests/CI to assert delivery. */
export interface RecordedPush {
  token: string;
  message: PushMessage;
  at: string;
}

/**
 * A deterministic, network-free push sender. It never calls out — it just
 * records every send in an in-process log so tests/CI can assert that the
 * reminders worker delivered without a device or the network. Used whenever no
 * push provider is configured (or PUSH_PROVIDER=fake). NOT real delivery.
 */
export class FakePushSender implements PushSender {
  /** Every send, newest last. Exposed for assertions. */
  readonly sent: RecordedPush[] = [];

  async send(token: string, message: PushMessage): Promise<PushResult> {
    this.sent.push({ token, message, at: new Date().toISOString() });
    return { ok: true, id: `fake-${this.sent.length}` };
  }

  /** Test helper: every send recorded for a given token. */
  sentTo(token: string): RecordedPush[] {
    return this.sent.filter((s) => s.token === token);
  }
}
