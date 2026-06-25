import type { Response } from 'express';
import type { ApiSuccess } from '@thebrain/types';

/** Write a standard success envelope. */
export function ok<T>(res: Response, data: T, status = 200): Response {
  const body: ApiSuccess<T> = { ok: true, data };
  return res.status(status).json(body);
}
