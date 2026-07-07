import type {
  ApiResponse,
  AuthResult,
  CaptureRequest,
  CaptureResponse,
  LoginRequest,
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
   */
  async captureVoice(clip: VoiceClip, idempotencyKey: string, isPrivate = false): Promise<CaptureResponse> {
    const token = getToken();
    const form = new FormData();
    // React Native's FormData accepts this { uri, name, type } shape for files.
    form.append('audio', {
      uri: clip.uri,
      name: clip.name ?? 'capture.m4a',
      type: clip.mimeType ?? 'audio/m4a',
    } as unknown as Blob);
    form.append('idempotencyKey', idempotencyKey);
    form.append('isPrivate', String(isPrivate));

    const res = await fetch(`${BASE_URL}/memory/capture-voice`, {
      method: 'POST',
      // Do NOT set Content-Type — RN sets the multipart boundary for us.
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      body: form,
    });
    const body = (await res.json()) as ApiResponse<CaptureResponse>;
    if (!body.ok) throw new Error(body.error.message);
    return body.data;
  },
};
