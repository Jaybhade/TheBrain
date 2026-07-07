import { mkdir } from 'node:fs/promises';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  askRequestSchema,
  captureRequestSchema,
  importRequestSchema,
  memoryListQuerySchema,
  paginationQuerySchema,
  uuid,
} from '@thebrain/types';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { validate } from '../../shared/middleware/validate.js';
import { FixedWindowRateLimiter, rateLimit } from '../../shared/middleware/rate-limit.js';
import { requireAuth } from '../auth/index.js';
import { env } from '../../config/env.js';
import { memoryController } from './memory.controller.js';

/** Import is rate-limited to 3 requests/minute per user (#63) to prevent abuse. */
const importLimiter = new FixedWindowRateLimiter(3, 60_000);

// Ensure the upload directory exists before any route can use it.
await mkdir(env.UPLOAD_DIR, { recursive: true });

const upload = multer({
  dest: env.UPLOAD_DIR,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB max
});

export const memoryRouter: Router = Router();

// Every memory route is owner-scoped — auth first.
memoryRouter.use(requireAuth);

memoryRouter.post(
  '/capture',
  validate({ body: captureRequestSchema }),
  asyncHandler(memoryController.capture),
);

// Voice capture: multipart/form-data with an `audio` file field.
// Multer saves the file to UPLOAD_DIR; controller ACKs and fires async STT.
memoryRouter.post(
  '/capture-voice',
  upload.single('audio'),
  asyncHandler(memoryController.captureVoice),
);

memoryRouter.get(
  '/',
  validate({ query: memoryListQuerySchema }),
  asyncHandler(memoryController.list),
);

memoryRouter.post('/ask', validate({ body: askRequestSchema }), asyncHandler(memoryController.ask));

// Bulk import (#63). Rate-limited per user (3/min) — the limiter runs after
// requireAuth (router-level) so it can key on the user id. The status route is
// literal (`/import/status/:batchId`), registered before the `/:id` param route.
memoryRouter.post(
  '/import',
  rateLimit(importLimiter, (req) => req.user!.sub),
  validate({ body: importRequestSchema }),
  asyncHandler(memoryController.importMemories),
);
memoryRouter.get(
  '/import/status/:batchId',
  validate({ params: z.object({ batchId: uuid }) }),
  asyncHandler(memoryController.importStatus),
);

// Consolidation reversal (#203, ADR-0008). Owner-scoped POSTs that undo an
// automated rewrite: un-merge a J1 compaction / un-supersede a J5 belief. Placed
// before the `/:id` GET; `:id` validated as a uuid. Admin surface calls these
// later — no UI in this ticket.
memoryRouter.post(
  '/:id/reverse-merge',
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(memoryController.reverseMerge),
);
memoryRouter.post(
  '/:id/reverse-supersession',
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(memoryController.reverseSupersession),
);

// Persisted ask conversations (#265, §05.9). Owner-scoped list + detail + soft
// delete. Registered BEFORE the `/:id` memory routes so the literal
// `/conversations` prefix never gets swallowed by the `:id` param route.
memoryRouter.get(
  '/conversations',
  validate({ query: paginationQuerySchema }),
  asyncHandler(memoryController.listConversations),
);
memoryRouter.get(
  '/conversations/:id',
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(memoryController.getConversation),
);
memoryRouter.delete(
  '/conversations/:id',
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(memoryController.removeConversation),
);

// Owner-scoped detail (#53). Registered LAST so the param route never shadows
// the literal `/capture`, `/capture-voice`, `/ask`, `/conversations` or `/`
// routes above. `:id` is validated as a uuid (a non-uuid → 400, not a stray 404).
memoryRouter.get(
  '/:id',
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(memoryController.getById),
);

// Soft-delete (#111). Owner-scoped like every route above; `:id` validated as
// a uuid. Sets status='tombstoned' (never a hard DELETE on the source) — the
// audited purge job is the only path that may eventually hard-delete.
memoryRouter.delete(
  '/:id',
  validate({ params: z.object({ id: uuid }) }),
  asyncHandler(memoryController.remove),
);
