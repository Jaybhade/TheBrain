import type { ApiResponse, CaptureRequest, CaptureResponse } from '@thebrain/types';

const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:4000/api';

async function request<T>(path: string, init?: RequestInit, token?: string): Promise<T> {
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

export const api = {
  /** CAPTURE — the one job the mobile app exists for. */
  capture(input: CaptureRequest, token: string) {
    return request<CaptureResponse>(
      '/memory/capture',
      { method: 'POST', body: JSON.stringify(input) },
      token,
    );
  },
};
