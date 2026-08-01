import { File, UploadType } from 'expo-file-system';
import type {
  ApiResponse,
  AskRequest,
  AskResponse,
  AuthResult,
  CaptureRequest,
  CaptureResponse,
  ClientConfigResponse,
  LoginRequest,
  Memory,
  Notification,
  NotificationFeedbackOutcome,
  RegisterTokenRequest,
} from '@thebrain/types';

const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:4000/api';

/**
 * A failed API call that PRESERVES the HTTP status. Callers need to tell an
 * expired session (401, after a refresh attempt already failed) apart from a
 * network/server failure — they mean opposite things to the user: "sign in
 * again" vs "your text is safe, try again". The old code threw a bare Error,
 * so every failure rendered as the same misleading "try again".
 */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * The auth context injects the current access token here so every call can
 * attach a bearer header without threading the token through call sites.
 */
let getToken: () => string | null = () => null;
export function setTokenProvider(provider: () => string | null): void {
  getToken = provider;
}

/**
 * The auth context injects its refresh routine here. Returns true when a NEW
 * access token is now live (so the caller may retry once), false when the
 * session is genuinely over.
 *
 * This is the seam that fixes the "Send failed — try again" bug: the access
 * token expires after JWT_ACCESS_TTL (900s), and without this every call made
 * more than 15 minutes after sign-in returned 401 forever, because the stored
 * refresh token was written to SecureStore and never used.
 */
let refreshSession: (() => Promise<boolean>) | null = null;
export function setSessionRefresher(fn: (() => Promise<boolean>) | null): void {
  refreshSession = fn;
}

/**
 * One authenticated attempt. Split out so both the initial call and the
 * post-refresh retry send an IDENTICAL request with a freshly-read token —
 * `getToken()` is re-read per attempt, so the retry picks up the rotated token.
 */
async function attempt<T>(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: ApiResponse<T> }> {
  const token = getToken();
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  return { status: res.status, body: (await res.json()) as ApiResponse<T> };
}

/**
 * Authenticated request with transparent one-shot re-auth. On a 401 we refresh
 * the session and replay the request EXACTLY once; a second 401 (or a failed
 * refresh) surfaces as an ApiError so the UI can say "sign in again".
 *
 * Retrying only once is deliberate: refresh tokens are single-use and rotated
 * server-side, so a retry loop would burn tokens and mask a real auth failure.
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const first = await attempt<T>(path, init);
  if (first.body.ok) return first.body.data;

  if (first.status === 401 && refreshSession) {
    const refreshed = await refreshSession();
    if (refreshed) {
      const second = await attempt<T>(path, init);
      if (second.body.ok) return second.body.data;
      throw new ApiError(second.body.error.message, second.status);
    }
  }

  throw new ApiError(first.body.error.message, first.status);
}

/**
 * The refresh call itself — UNAUTHENTICATED (it carries the refresh token in the
 * body, not a bearer header) and deliberately outside {@link request}, so a 401
 * here can never recurse back into the refresh path.
 */
async function attemptRefresh(refreshToken: string): Promise<AuthResult> {
  const res = await fetch(`${BASE_URL}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });
  const body = (await res.json()) as ApiResponse<AuthResult>;
  if (!body.ok) throw new ApiError(body.error.message, res.status);
  return body.data;
}

/**
 * What a CLIENT sends to ask. `AskRequest` is the zod schema's OUTPUT type, so
 * server-side defaults (`limit`) are required there — a caller should not have
 * to restate a default the server owns. This is the input shape: everything the
 * server defaults is optional.
 */
export type AskInput = Omit<AskRequest, 'limit'> & { limit?: number };

/** A recorded clip ready to upload as multipart/form-data. */
export interface VoiceClip {
  uri: string;
  /** e.g. `audio/m4a`; defaults applied at the call site. */
  mimeType?: string;
  /** Filename the server sees; the extension should match the codec. */
  name?: string;
}

export const api = {
  /**
   * UNAUTHENTICATED client bootstrap (#263): the two mobile version-gate floors.
   * Called on boot BEFORE auth (a blocked client may not be able to log in). The
   * caller FAILS OPEN if this throws (network/endpoint down) — the app boots
   * normally rather than bricking capture (ui-spec M2).
   */
  clientConfig() {
    return request<ClientConfigResponse>('/meta/client-config');
  },

  /** Email + password → access/refresh tokens. */
  login(input: LoginRequest) {
    return request<AuthResult>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /**
   * Trade a refresh token for a fresh pair. The server rotates single-use, so
   * the returned refresh token MUST replace the stored one — replaying a spent
   * token is rejected. Called only by the auth context's refresh routine; it
   * deliberately does NOT go through the 401-retry path in `request` (a failing
   * refresh must not recurse into itself).
   */
  refresh(refreshToken: string) {
    return attemptRefresh(refreshToken);
  },

  /**
   * Register this device's Expo push token so the backend can deliver reminders
   * (#9). Called after login once we have a token + notification permission.
   */
  registerPushToken(input: RegisterTokenRequest) {
    return request<{ registered: boolean }>('/notifications/register-token', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /**
   * INFORM feed (#258) — the caller's notifications, newest deliver-time first.
   * Owner-scoped server-side; the client just renders what it's given.
   */
  listNotifications() {
    return request<{ items: Notification[] }>('/notifications');
  },

  /** Dismiss a notification from the feed (#258). */
  dismissNotification(id: string) {
    return request<Notification>(`/notifications/${id}/dismiss`, { method: 'POST' });
  },

  /**
   * Rate a notification from the feed (#258): `glad` / `not-useful` (or `engaged`).
   * Feeds the #120 feedback loop; `glad` is the #204 exit-gate rating event.
   */
  rateNotification(id: string, outcome: NotificationFeedbackOutcome) {
    return request<{ notification: Notification }>(`/notifications/${id}/feedback`, {
      method: 'POST',
      body: JSON.stringify({ outcome }),
    });
  },

  /** CAPTURE (text) — the JSON path. ACK'd 202, processed async. */
  capture(input: CaptureRequest) {
    return request<CaptureResponse>('/memory/capture', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /**
   * CAPTURE (voice) — multipart upload of the recorded clip under the `audio`
   * field. The server runs STT + encode asynchronously and ACKs 202. We send
   * the idempotencyKey as a text field so retries never double-write. `isPrivate`
   * (#207) rides along as a text field so the privacy fence applies to voice too.
   *
   * Uploaded via expo-file-system's native multipart task (`File.upload`) — the
   * global `fetch` here is Expo's WinterCG fetch, whose FormData does NOT accept
   * React Native's `{ uri }` file part ("Unsupported FormDataPart implementation"),
   * so we hand the file to the native uploader by URI instead.
   */
  async captureVoice(clip: VoiceClip, idempotencyKey: string, isPrivate = false): Promise<CaptureResponse> {
    // This path bypasses `request` (native multipart uploader), so it needs the
    // SAME one-shot re-auth — otherwise a voice capture taken >15 min after
    // sign-in dies on an expired token while text captures recover. The shared
    // idempotencyKey makes the replay safe: a retry can never double-write.
    const send = async () => {
      const token = getToken();
      const file = new File(clip.uri);
      const result = await file.upload(`${BASE_URL}/memory/capture-voice`, {
        httpMethod: 'POST',
        uploadType: UploadType.MULTIPART,
        fieldName: 'audio',
        mimeType: clip.mimeType ?? 'audio/m4a',
        parameters: { idempotencyKey, isPrivate: String(isPrivate) },
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      return { status: result.status, body: JSON.parse(result.body) as ApiResponse<CaptureResponse> };
    };

    const first = await send();
    if (first.body.ok) return first.body.data;

    if (first.status === 401 && refreshSession) {
      const refreshed = await refreshSession();
      if (refreshed) {
        const second = await send();
        if (second.body.ok) return second.body.data;
        throw new ApiError(second.body.error.message, second.status);
      }
    }

    throw new ApiError(first.body.error.message, first.status);
  },

  /**
   * ASK (#321) — the recall verb. Owner-scoped server-side; the client just
   * renders what it is given.
   *
   * Goes through `request`, so it inherits the #318 one-shot refresh-and-retry:
   * a question asked more than JWT_ACCESS_TTL after sign-in re-authenticates
   * transparently instead of being lost.
   *
   * A GROUNDED MISS IS NOT AN ERROR. When retrieval finds nothing above the
   * §05.6 miss band the server still returns 200 with an honest answer, an
   * empty `citations` array and a floored `confidence` — callers must render
   * that as "no memory about this", never as a failure. Only a thrown ApiError
   * is a real failure.
   */
  ask(input: AskInput) {
    return request<AskResponse>('/memory/ask', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /** Owner-scoped memory detail (#53) — used to read back a voice capture's transcript. */
  getMemory(id: string) {
    return request<Memory>(`/memory/${id}`);
  },
};
