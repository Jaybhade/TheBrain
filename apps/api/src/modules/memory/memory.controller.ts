import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { logger } from '../../shared/logger.js';
import { enqueueEncode, enqueueVoiceEncode } from './memory.encoder.js';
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
    const items = await memoryService.list(userId(req), req.query.limit as unknown as number);
    return ok(res, { items, nextCursor: null });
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
      req.file.path,
      idempotencyKey,
    );
    ok(res, result, 202);
    if (enqueue) enqueueVoiceEncode(result.memoryId, req.file.path);
    return;
  },
};
