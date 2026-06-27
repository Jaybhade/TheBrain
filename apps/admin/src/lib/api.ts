import type { ApiResponse, AskRequest, AskResponse, AuthResult, LoginRequest, Memory, Paginated } from '@thebrain/types';

const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';

async function request<T>(path: string, init?: RequestInit, token?: string): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
    cache: 'no-store',
  });

  const body = (await res.json()) as ApiResponse<T>;
  if (!body.ok) {
    throw new Error(body.error.message);
  }
  return body.data;
}

/** Thin, fully-typed client over the TheBrain API — shares contracts with the backend. */
export const api = {
  login(input: LoginRequest) {
    return request<AuthResult>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  listMemories(token: string, limit = 20) {
    return request<Paginated<Memory>>(`/memory?limit=${limit}`, undefined, token);
  },
  getAdminStats(token: string) {
    return request<{
      userCount: number;
      memoryCount: number;
      memoriesByTier: Record<string, number>;
    }>('/admin/stats', undefined, token);
  },
  getAdminHealth(token: string) {
    return request<{
      services: Record<string, { status: string }>;
    }>('/admin/health', undefined, token);
  },
  ask(input: AskRequest, token: string) {
    return request<AskResponse>('/memory/ask', {
      method: 'POST',
      body: JSON.stringify(input),
    }, token);
  },
};
