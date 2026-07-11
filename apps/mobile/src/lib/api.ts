import { File, UploadType } from 'expo-file-system';
import type {
  ApiResponse,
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
 * The auth context injects the current access token here so every call can
 * attach a bearer header without threading the token through call sites.
 */
let getToken: () => string | null = () => null;
export function setTokenProvider(provider: () => string | null): void {
  getToken = provider;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  const body = (await res.json()) as ApiResponse<T>;
  if (!body.ok) throw new Error(body.error.message);
  return body.data;
}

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
    const body = JSON.parse(result.body) as ApiResponse<CaptureResponse>;
    if (!body.ok) throw new Error(body.error.message);
    return body.data;
  },

  /** Owner-scoped memory detail (#53) — used to read back a voice capture's transcript. */
  getMemory(id: string) {
    return request<Memory>(`/memory/${id}`);
  },
};
