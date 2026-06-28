import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { MemoryListQuery } from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { logger } from '../../shared/logger.js';
import { enqueueEncode, enqueueVoiceEncode } from './encode-queue.js';
import { memoryService } from './memory.service.js';

function userId(req: Request): string {
  if (!req.user) throw ApiError.unauthorized();
  return req.user.sub;
}

export const memoryController = {
  async capture(req: Request, res: Response) {
    const startedAt = performance.now();
    // The request path does ONLY the durable write — no AI work.
    const { enqueue, ...result } = await memoryService.capture(userId(req), req.body);
    const elapsedMs = performance.now() - startedAt;
    logger.debug({ memoryId: result.memoryId, elapsedMs }, 'capture ACK');
    // ACK first, then hand off to the async encode seam (never blocks the
    // response). Only newly-written rows are enqueued; retries no-op.
    ok(res, result, 202);
    if (enqueue) enqueueEncode(result.memoryId);
    return;
  },

  async list(req: Request, res: Response) {
    // The route's `validate({ query: memoryListQuerySchema })` has already
    // coerced/defaulted `limit`, narrowed the optional `cursor`, and validated
    // the optional `q`/`tier`/`type` browse filters (#56) onto `req.query`
    // (Express 5 read-only getter, shadowed by the middleware).
    const { limit, cursor, q, tier, type } = req.query as unknown as MemoryListQuery;
    const page = await memoryService.list(userId(req), limit, cursor, { q, tier, type });
    return ok(res, page);
  },

  async ask(req: Request, res: Response) {
    const result = await memoryService.ask(userId(req), req.body);
    return ok(res, result);
  },

  /**
   * POST /memories/capture-voice
   * Accepts a multipart/form-data upload with an `audio` file field and an
   * optional `idempotencyKey` text field. ACKs immediately (202); STT + embed
   * runs asynchronously. Retries with the same key are idempotent.
   */
  async captureVoice(req: Request, res: Response) {
    if (!req.file) throw ApiError.badRequest('No audio file uploaded');
    const idempotencyKey =
      (req.body.idempotencyKey as string | undefined) ?? randomUUID();
    const { enqueue, ...result } = await memoryService.captureVoice(
      userId(req),
      idempotencyKey,
    );
    ok(res, result, 202);
    if (enqueue) enqueueVoiceEncode(result.memoryId, req.file.path);
    return;
  },
};
