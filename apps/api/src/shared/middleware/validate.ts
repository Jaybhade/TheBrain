import type { NextFunction, Request, Response } from 'express';
import { z, type ZodType } from 'zod';
import { ApiError } from '../http/api-error.js';

type Schemas = {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
};

/**
 * Validates and narrows `req.body` / `req.query` / `req.params` against zod
 * schemas. On failure it throws a 400 with the flattened issues.
 */
export function validate(schemas: Schemas) {
  return (req: Request, _res: Response, next: NextFunction) => {
    for (const key of ['body', 'query', 'params'] as const) {
      const schema = schemas[key];
      if (!schema) continue;
      const result = schema.safeParse(req[key]);
      if (!result.success) {
        throw ApiError.badRequest(`Invalid ${key}`, z.treeifyError(result.error));
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any)[key] = result.data;
    }
    next();
  };
}
