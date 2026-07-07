import { mkdir } from 'node:fs/promises';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { askRequestSchema, captureRequestSchema, memoryListQuerySchema, uuid } from '@thebrain/types';
import { asyncHandler } from '../../shared/http/async-handler.js';
import { validate } from '../../shared/middleware/validate.js';
import { requireAuth } from '../auth/index.js';
import { env } from '../../config/env.js';
import { memoryController } from './memory.controller.js';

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

// Owner-scoped detail (#53). Registered LAST so the param route never shadows
// the literal `/capture`, `/capture-voice`, `/ask` or `/` routes above. `:id`
// is validated as a uuid (a non-uuid → 400, not a stray 404).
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
