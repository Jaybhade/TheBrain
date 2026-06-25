import { z } from 'zod';

/**
 * Cross-cutting primitives shared by every contract in TheBrain.
 */

/** ISO-8601 timestamp string, e.g. "2026-06-25T10:30:00.000Z". */
export const isoDateTime = z.string().datetime({ offset: true });

/** A UUID v4 identifier. */
export const uuid = z.string().uuid();

/** Standard success envelope returned by the API. */
export const apiSuccess = <T extends z.ZodTypeAny>(data: T) =>
  z.object({
    ok: z.literal(true),
    data,
  });

/** Standard error envelope returned by the API. */
export const apiErrorSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

/** Generic success response shape (data-typed at the call site). */
export type ApiSuccess<T> = {
  ok: true;
  data: T;
};

export type ApiResponse<T> = ApiSuccess<T> | ApiError;

/** Cursor pagination request. */
export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
});
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

/** Cursor pagination envelope. */
export type Paginated<T> = {
  items: T[];
  nextCursor: string | null;
};
