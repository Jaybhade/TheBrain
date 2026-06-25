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
      // In Express 5 `req.query` and `req.params` are read-only getters, so a
      // plain assignment throws. Shadow them with an own data property holding
      // the parsed (coerced/defaulted) value; `req.body` is writable but we use
      // the same mechanism uniformly.
      Object.defineProperty(req, key, {
        value: result.data,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    next();
  };
}
