import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ImportRequest, MemoryListQuery, PaginationQuery } from '@thebrain/types';
import { ApiError } from '../../shared/http/api-error.js';
import { ok } from '../../shared/http/respond.js';
import { logger } from '../../shared/logger.js';
import { recordAckLatency } from './ack-latency.js';
import { enqueueEncode, enqueueVoiceEncode } from './encode-queue.js';
import { memoryService } from './memory.service.js';
import { supervisedAsk } from '../../platform/agents/supervisor.js';

function userId(req: Request): string {
  if (!req.user) throw ApiError.unauthorized();
  return req.user.sub;
}

export const memoryController = {
  async capture(req: Request, res: Response) {
    const startedAt = performance.now();
    // The request path does ONLY the durable write — no AI work.
    const owner = userId(req);
    const { enqueue, ...result } = await memoryService.capture(owner, req.body);
    const elapsedMs = performance.now() - startedAt;
    // Record the ACK latency sample so the Phase 0 exit-gate p95 (< 400ms) is
    // measured, not asserted — surfaced via GET /admin/stats (#73).
    recordAckLatency(elapsedMs);
    logger.debug({ memoryId: result.memoryId, elapsedMs }, 'capture ACK');
    // ACK first, then hand off to the async encode seam (never blocks the
    // response). Only newly-written rows are enqueued; retries no-op.
    ok(res, result, 202);
    if (enqueue) enqueueEncode(result.memoryId, owner);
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

  /**
   * GET /memory/:id — owner-scoped detail (#53). The route validates `:id` is a
   * uuid. A missing memory OR one owned by another user returns 404 (never 403):
   * we don't leak the existence of someone else's memory.
   */
  async getById(req: Request, res: Response) {
    // The route's `validate({ params })` has already narrowed `:id` to a uuid
    // string; the Express type stays the loose `string | string[]`, so read it
    // through the validated shape.
    const { id } = req.params as unknown as { id: string };
    const memory = await memoryService.getById(userId(req), id);
    if (!memory) throw ApiError.notFound('Memory not found');
    return ok(res, memory);
  },

  async ask(req: Request, res: Response) {
    // Routed through the multi-agent supervisor (#238, ADR-0009): intent=ask →
    // recall agent → memoryService.ask. Behaviour-preserving (the recall agent
    // delegates to the same service method); the supervisor adds budget + trace.
    const result = await supervisedAsk({ userId: userId(req), payload: req.body });
    return ok(res, result);
  },

  /**
   * GET /memory/conversations — the user's persisted ask threads (#265, §05.9),
   * newest-first, paginated. Owner-scoped; tombstoned threads excluded.
   */
  async listConversations(req: Request, res: Response) {
    const { limit, cursor } = req.query as unknown as PaginationQuery;
    const page = await memoryService.listConversations(userId(req), limit, cursor);
    return ok(res, page);
  },

  /**
   * GET /memory/conversations/:id — one thread + its turns (#265). The route
   * validates `:id` is a uuid. A missing thread OR one owned by another user
   * returns 404 (never 403 — we don't leak the existence of someone else's
   * thread; the M8 isolation check).
   */
  async getConversation(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    const conversation = await memoryService.getConversation(userId(req), id);
    if (!conversation) throw ApiError.notFound('Conversation not found');
    return ok(res, conversation);
  },

  /**
   * DELETE /memory/conversations/:id — soft-delete a thread (#265, §2.3). Sets
   * status='tombstoned' (never a hard DELETE); owner-scoped, so a missing thread,
   * another user's, or an already-tombstoned one all return 404. 204 on success.
   */
  async removeConversation(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    const deleted = await memoryService.deleteConversation(userId(req), id);
    if (!deleted) throw ApiError.notFound('Conversation not found');
    res.status(204).end();
    return;
  },

  /**
   * DELETE /memory/:id — soft-delete (#111). The route validates `:id` is a
   * uuid. Owner-scoped: a missing memory, one owned by another user, or one
   * already tombstoned all return 404 (never 403 — we don't leak the existence
   * of someone else's memory). On success the row is tombstoned (retained, NOT
   * hard-deleted) and we reply 204 No Content.
   */
  async remove(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    const deleted = await memoryService.deleteMemory(userId(req), id);
    if (!deleted) throw ApiError.notFound('Memory not found');
    res.status(204).end();
    return;
  },

  /**
   * POST /memory/import — bulk-ingest notes (#63). Partial success: returns the
   * batch id, accepted/rejected counts, the accepted ids, and per-item errors.
   * Rate-limited (3/min/user) by route middleware.
   */
  async importMemories(req: Request, res: Response) {
    const items = req.body as ImportRequest;
    return ok(res, await memoryService.importMemories(userId(req), items));
  },

  /** GET /memory/import/status/:batchId — encode progress for a batch (#63). */
  async importStatus(req: Request, res: Response) {
    const { batchId } = req.params as unknown as { batchId: string };
    return ok(res, await memoryService.getImportStatus(userId(req), batchId));
  },

  /**
   * POST /memories/:id/reverse-merge — un-merge a J1 compaction (#203). Restores
   * the merged fragments and tombstones the merged object. Owner-scoped; a 404
   * when `:id` is not a mergeable object owned by the caller.
   */
  async reverseMerge(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    const result = await memoryService.reverseMerge(userId(req), id);
    if (!result) throw ApiError.notFound('No reversible merge found for this id');
    return ok(res, result);
  },

  /**
   * POST /memories/:id/reverse-supersession — un-supersede a J5 belief (#203).
   * Restores the old belief to active. Owner-scoped; a 404 when `:id` is not a
   * tombstoned-superseded belief owned by the caller.
   */
  async reverseSupersession(req: Request, res: Response) {
    const { id } = req.params as unknown as { id: string };
    const result = await memoryService.reverseSupersession(userId(req), id);
    if (!result) throw ApiError.notFound('No reversible supersession found for this id');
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
    // Multipart text field arrives as a string; only the literal 'true' arms privacy (#207).
    const isPrivate = req.body.isPrivate === 'true';
    const owner = userId(req);
    const { enqueue, ...result } = await memoryService.captureVoice(
      owner,
      idempotencyKey,
      isPrivate,
    );
    ok(res, result, 202);
    if (enqueue) enqueueVoiceEncode(result.memoryId, req.file.path, owner);
    return;
  },
};
