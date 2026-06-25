import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { ApiError as ApiErrorBody } from '@thebrain/types';
import { ApiError } from '../http/api-error.js';
import { logger } from '../logger.js';

/** 404 fallthrough for unmatched routes. */
export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(ApiError.notFound('Route not found'));
};

/** Terminal error handler — every failure becomes the standard envelope. */
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const apiError =
    err instanceof ApiError ? err : ApiError.internal(err instanceof Error ? err.message : undefined);

  if (apiError.statusCode >= 500) {
    logger.error({ err }, 'Unhandled error');
  }

  const body: ApiErrorBody = {
    ok: false,
    error: {
      code: apiError.code,
      message: apiError.message,
      details: apiError.details,
    },
  };
  res.status(apiError.statusCode).json(body);
};
