import { mkdir } from 'node:fs/promises';
import { Router } from 'express';
import multer from 'multer';
import { askRequestSchema, captureRequestSchema, memoryListQuerySchema } from '@thebrain/types';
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
