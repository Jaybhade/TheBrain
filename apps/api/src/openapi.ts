/**
 * OpenAPI 3.1 spec generator (#64).
 *
 * The API's public shape is driven by the `@thebrain/types` Zod schemas — the
 * single source of truth. Rather than hand-maintain YAML that drifts from the
 * code, we convert each request/response schema to JSON Schema with zod 4's
 * native `z.toJSONSchema()` and assemble an OpenAPI **3.1** document (3.1 is a
 * superset of JSON Schema draft 2020-12, so the native output drops in cleanly).
 *
 * DESIGN NOTES
 * - We do NOT use `@asteasolutions/zod-to-openapi`: it targets zod 3 and this
 *   repo is on zod 4 (`z.toJSONSchema()` is built in — no dependency needed).
 * - Each operation's schemas are converted **inline / self-contained** (no
 *   shared `$ref` components). This trades a little duplication for robustness:
 *   every operation validates on its own and there is no cross-`$ref`
 *   resolution to get wrong. The spec is generated, so the duplication costs
 *   nothing to maintain.
 * - Success responses are wrapped in the standard envelope `{ ok: true, data }`
 *   (see `apiSuccess` in `@thebrain/types`), matching `respond.ok()`. The error
 *   envelope (`apiErrorSchema`) is emitted as a reusable component and every
 *   operation references it for its 4xx/5xx responses.
 * - `z.toJSONSchema()` can't represent a few exotic types (e.g. bare
 *   `z.unknown()` becomes an empty schema `{}` = "any"). That is acceptable —
 *   the goal is a useful, accurate spec of the endpoint surface, not 100%
 *   fidelity on free-form fields. `unrepresentable: 'any'` makes that explicit
 *   instead of throwing.
 */
import { z, type ZodType } from 'zod';
import {
  // common
  apiErrorSchema,
  apiSuccess,
  paginationQuerySchema,
  uuid,
  // auth
  authResultSchema,
  loginRequestSchema,
  registerRequestSchema,
  userSchema,
  adminUserListQuerySchema,
  adminUserListResponseSchema,
  changeUserRoleRequestSchema,
  adminUserSummarySchema,
  revokeSessionsResponseSchema,
  adminMemoryListQuerySchema,
  adminMemoryListResponseSchema,
  adminMemoryViewSchema,
  adminConversationListQuerySchema,
  adminConversationListResponseSchema,
  adminConversationDetailSchema,
  auditLogQuerySchema,
  auditLogResponseSchema,
  userStatusChangeResponseSchema,
  // verbs
  captureRequestSchema,
  captureResponseSchema,
  askRequestSchema,
  askResponseSchema,
  importRequestSchema,
  importResponseSchema,
  importStatusResponseSchema,
  memorySchema,
  memoryListQuerySchema,
  memorySummarySchema,
  notificationSchema,
  notificationFeedbackRequestSchema,
  registerTokenRequestSchema,
  operatorSendRequestSchema,
  operatorSendResponseSchema,
  conversationSchema,
  conversationDetailSchema,
  // config
  clientConfigResponseSchema,
  configPatchRequestSchema,
  configListResponseSchema,
  configEntrySchema,
  // flags
  flagKeySchema,
  flagListResponseSchema,
  flagUpsertRequestSchema,
  featureFlagSchema,
  flagExposureStatsSchema,
} from '@thebrain/types';

/** JSON-Schema-ish object (OpenAPI 3.1 schema objects are JSON Schema 2020-12). */
type JsonSchema = Record<string, unknown>;

/** A path parameter (always `in: 'path'`, always required). */
interface PathParam {
  readonly name: string;
  readonly schema: ZodType;
  readonly description?: string;
}

/** One documented operation. */
interface RouteDoc {
  readonly method: 'get' | 'post' | 'patch' | 'put' | 'delete';
  /** Full path including the `/api` prefix, OpenAPI-style params (`{id}`). */
  readonly path: string;
  readonly tag: string;
  readonly summary: string;
  /** `true` when the endpoint is mounted behind `requireAuth`. */
  readonly requiresAuth: boolean;
  /** Path parameters, if any. */
  readonly params?: readonly PathParam[];
  /** Query-string schema, if the route validates one. */
  readonly query?: ZodType;
  /** Request body schema, if the route accepts JSON. */
  readonly body?: ZodType;
  /** `multipart/form-data` request (voice capture) — documented, not schema'd. */
  readonly multipart?: boolean;
  /** Response `data` schema (before the success envelope is applied). */
  readonly response?: ZodType;
  /** Success status code (defaults to 200). */
  readonly successStatus?: number;
}

const API_PREFIX = '/api';

/** Ad-hoc response `data` shapes returned inline by controllers (not in @thebrain/types). */
const healthResponseSchema = z.object({ status: z.literal('ok'), uptime: z.number() });
const logoutResponseSchema = z.object({ success: z.literal(true) });
const registerTokenResponseSchema = z.object({ registered: z.literal(true) });

/**
 * The route manifest — the SINGLE place that maps every registered endpoint to
 * its Zod schemas. Keep this in lockstep with the module `*.routes.ts` files;
 * `openapi.test.ts` fails the build if a registered route is missing here.
 */
export const ROUTE_DOCS: readonly RouteDoc[] = [
  /* ── health ──────────────────────────────────────────────────────────── */
  {
    method: 'get',
    path: `${API_PREFIX}/health`,
    tag: 'health',
    summary: 'Liveness probe.',
    requiresAuth: false,
    response: healthResponseSchema,
  },

  /* ── meta (public) ───────────────────────────────────────────────────── */
  {
    method: 'get',
    path: `${API_PREFIX}/meta/client-config`,
    tag: 'meta',
    summary: 'Client bootstrap: version floors (+ flag snapshot when authed).',
    requiresAuth: false,
    response: clientConfigResponseSchema,
  },

  /* ── auth ────────────────────────────────────────────────────────────── */
  {
    method: 'post',
    path: `${API_PREFIX}/auth/register`,
    tag: 'auth',
    summary: 'Create an account and issue tokens.',
    requiresAuth: false,
    body: registerRequestSchema,
    response: authResultSchema,
    successStatus: 201,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/auth/login`,
    tag: 'auth',
    summary: 'Authenticate and issue tokens.',
    requiresAuth: false,
    body: loginRequestSchema,
    response: authResultSchema,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/auth/refresh`,
    tag: 'auth',
    summary: 'Rotate the refresh token (cookie or body) into a new access token.',
    requiresAuth: false,
    response: authResultSchema,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/auth/logout`,
    tag: 'auth',
    summary: 'Revoke the current session.',
    requiresAuth: false,
    response: logoutResponseSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/auth/me`,
    tag: 'auth',
    summary: 'The authenticated user.',
    requiresAuth: true,
    response: userSchema,
  },

  /* ── memory (capture · remember · ask) ───────────────────────────────── */
  {
    method: 'post',
    path: `${API_PREFIX}/memory/capture`,
    tag: 'memory',
    summary: 'Capture a memory (durable write; async encode).',
    requiresAuth: true,
    body: captureRequestSchema,
    response: captureResponseSchema,
    successStatus: 202,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/memory/capture-voice`,
    tag: 'memory',
    summary: 'Voice capture: multipart audio upload; async transcription + encode.',
    requiresAuth: true,
    multipart: true,
    response: captureResponseSchema,
    successStatus: 202,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/memory`,
    tag: 'memory',
    summary: 'List the caller’s memories (paginated, filterable).',
    requiresAuth: true,
    query: memoryListQuerySchema,
    response: paginatedOf(memorySummarySchema),
  },
  {
    method: 'post',
    path: `${API_PREFIX}/memory/ask`,
    tag: 'memory',
    summary: 'Ask over memories (recall + synthesis with citations).',
    requiresAuth: true,
    body: askRequestSchema,
    response: askResponseSchema,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/memory/import`,
    tag: 'memory',
    summary: 'Bulk import existing notes (rate-limited 3/min).',
    requiresAuth: true,
    body: importRequestSchema,
    response: importResponseSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/memory/import/status/{batchId}`,
    tag: 'memory',
    summary: 'Encode progress for one import batch.',
    requiresAuth: true,
    params: [{ name: 'batchId', schema: uuid }],
    response: importStatusResponseSchema,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/memory/{id}/reverse-merge`,
    tag: 'memory',
    summary: 'Reverse an automated compaction merge (ADR-0008).',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    response: memorySchema,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/memory/{id}/reverse-supersession`,
    tag: 'memory',
    summary: 'Reverse an automated belief supersession (ADR-0008).',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    response: memorySchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/memory/conversations`,
    tag: 'memory',
    summary: 'List persisted ask conversations (paginated).',
    requiresAuth: true,
    query: paginationQuerySchema,
    response: paginatedOf(conversationSchema),
  },
  {
    method: 'get',
    path: `${API_PREFIX}/memory/conversations/{id}`,
    tag: 'memory',
    summary: 'One ask conversation with its turns.',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    response: conversationDetailSchema,
  },
  {
    method: 'delete',
    path: `${API_PREFIX}/memory/conversations/{id}`,
    tag: 'memory',
    summary: 'Soft-delete an ask conversation.',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    successStatus: 204,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/memory/{id}`,
    tag: 'memory',
    summary: 'Owner-scoped memory detail.',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    response: memorySchema,
  },
  {
    method: 'delete',
    path: `${API_PREFIX}/memory/{id}`,
    tag: 'memory',
    summary: 'Soft-delete a memory (tombstone; never a hard delete).',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    successStatus: 204,
  },

  /* ── notifications (inform) ──────────────────────────────────────────── */
  {
    method: 'post',
    path: `${API_PREFIX}/notifications/register-token`,
    tag: 'notifications',
    summary: 'Register a push token for the caller.',
    requiresAuth: true,
    body: registerTokenRequestSchema,
    response: registerTokenResponseSchema,
    successStatus: 201,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/notifications/operator/send`,
    tag: 'notifications',
    summary: 'Operator-composed send to one user or broadcast (superadmin).',
    requiresAuth: true,
    body: operatorSendRequestSchema,
    response: operatorSendResponseSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/notifications`,
    tag: 'notifications',
    summary: 'The caller’s in-app inform feed.',
    requiresAuth: true,
    response: z.object({
      items: z.array(notificationSchema),
      feedbackCopyVariant: z.string(),
    }),
  },
  {
    method: 'post',
    path: `${API_PREFIX}/notifications/{id}/dismiss`,
    tag: 'notifications',
    summary: 'Dismiss one notification.',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    response: notificationSchema,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/notifications/{id}/feedback`,
    tag: 'notifications',
    summary: 'Rate one notification (feedback loop).',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    body: notificationFeedbackRequestSchema,
    response: notificationSchema,
  },

  /* ── admin (role-gated) ──────────────────────────────────────────────── */
  {
    method: 'get',
    path: `${API_PREFIX}/admin/stats`,
    tag: 'admin',
    summary: 'System stats (ACK-latency p95, counts).',
    requiresAuth: true,
    response: z.record(z.string(), z.unknown()),
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/health`,
    tag: 'admin',
    summary: 'Deep health of backing subsystems.',
    requiresAuth: true,
    response: z.record(z.string(), z.unknown()),
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/users`,
    tag: 'admin',
    summary: 'List users (admin plane).',
    requiresAuth: true,
    query: adminUserListQuerySchema,
    response: adminUserListResponseSchema,
  },
  {
    method: 'patch',
    path: `${API_PREFIX}/admin/users/{id}/role`,
    tag: 'admin',
    summary: 'Change a user’s role.',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    body: changeUserRoleRequestSchema,
    response: adminUserSummarySchema,
  },
  {
    method: 'delete',
    path: `${API_PREFIX}/admin/users/{id}/sessions`,
    tag: 'admin',
    summary: 'Revoke all of a user’s sessions.',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    response: revokeSessionsResponseSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/users/{id}/memories`,
    tag: 'admin',
    summary: 'Cross-user memory browser (superadmin; audited, redacted).',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    query: adminMemoryListQuerySchema,
    response: adminMemoryListResponseSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/users/{id}/memories/{memoryId}`,
    tag: 'admin',
    summary: 'Cross-user memory detail (superadmin; audited, redacted).',
    requiresAuth: true,
    params: [
      { name: 'id', schema: uuid },
      { name: 'memoryId', schema: uuid },
    ],
    response: adminMemoryViewSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/users/{id}/conversations`,
    tag: 'admin',
    summary: 'Cross-user ask-conversation list (superadmin; audited).',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    query: adminConversationListQuerySchema,
    response: adminConversationListResponseSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/users/{id}/conversations/{conversationId}`,
    tag: 'admin',
    summary: 'Cross-user ask-conversation detail (superadmin; audited, redacted).',
    requiresAuth: true,
    params: [
      { name: 'id', schema: uuid },
      { name: 'conversationId', schema: uuid },
    ],
    response: adminConversationDetailSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/audit`,
    tag: 'admin',
    summary: 'Unified audit log (superadmin; cursor-paginated).',
    requiresAuth: true,
    query: auditLogQuerySchema,
    response: auditLogResponseSchema,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/admin/users/{id}/suspend`,
    tag: 'admin',
    summary: 'Suspend a user account (superadmin; audited).',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    response: userStatusChangeResponseSchema,
  },
  {
    method: 'post',
    path: `${API_PREFIX}/admin/users/{id}/reactivate`,
    tag: 'admin',
    summary: 'Reactivate a suspended account (superadmin; audited).',
    requiresAuth: true,
    params: [{ name: 'id', schema: uuid }],
    response: userStatusChangeResponseSchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/config`,
    tag: 'admin',
    summary: 'List runtime config knobs (superadmin).',
    requiresAuth: true,
    response: configListResponseSchema,
  },
  {
    method: 'patch',
    path: `${API_PREFIX}/admin/config`,
    tag: 'admin',
    summary: 'Update one runtime config knob (superadmin; audited).',
    requiresAuth: true,
    body: configPatchRequestSchema,
    response: configEntrySchema,
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/flags`,
    tag: 'admin',
    summary: 'List feature flags (superadmin).',
    requiresAuth: true,
    response: flagListResponseSchema,
  },
  {
    method: 'put',
    path: `${API_PREFIX}/admin/flags/{key}`,
    tag: 'admin',
    summary: 'Create or update one feature flag (superadmin; audited).',
    requiresAuth: true,
    params: [{ name: 'key', schema: flagKeySchema }],
    body: flagUpsertRequestSchema,
    response: featureFlagSchema,
  },
  {
    method: 'delete',
    path: `${API_PREFIX}/admin/flags/{key}`,
    tag: 'admin',
    summary: 'Delete one feature flag (superadmin; audited).',
    requiresAuth: true,
    params: [{ name: 'key', schema: flagKeySchema }],
    response: z.object({ deleted: z.boolean() }),
  },
  {
    method: 'get',
    path: `${API_PREFIX}/admin/flags/{key}/exposures`,
    tag: 'admin',
    summary: 'Per-variant A/B exposure readout for one flag (superadmin).',
    requiresAuth: true,
    params: [{ name: 'key', schema: flagKeySchema }],
    response: flagExposureStatsSchema,
  },
];

/** The cursor-pagination envelope (`{ items, nextCursor }`) around `item`. */
function paginatedOf(item: ZodType): ZodType {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
  });
}

/**
 * Convert a Zod schema to a JSON Schema object for OpenAPI 3.1. We target JSON
 * Schema 2020-12 (what OpenAPI 3.1 embeds) and tolerate unrepresentable types
 * by mapping them to "any" rather than throwing — a bare `z.unknown()`/`z.record`
 * value becomes an open schema, which is the honest representation.
 */
function toJsonSchema(schema: ZodType): JsonSchema {
  const out = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    unrepresentable: 'any',
    // Inline everything; we deliberately avoid shared $ref components.
    io: 'output',
  }) as JsonSchema;
  // OpenAPI 3.1 schema objects must not carry the JSON Schema `$schema` dialect
  // keyword — strip it so validators don't complain.
  delete out.$schema;
  return out;
}

/** The success envelope `{ ok: true, data }` as a JSON Schema. */
function successEnvelope(dataSchema: ZodType | undefined): JsonSchema {
  if (!dataSchema) {
    // No body (e.g. 204) — still a valid envelope with a null data slot.
    return toJsonSchema(apiSuccess(z.null()));
  }
  return toJsonSchema(apiSuccess(dataSchema));
}

/** Build the OpenAPI `responses` object for one operation. */
function buildResponses(route: RouteDoc): JsonSchema {
  const status = route.successStatus ?? 200;
  const responses: JsonSchema = {};

  if (status === 204) {
    responses['204'] = { description: 'No content.' };
  } else {
    responses[String(status)] = {
      description: 'Success.',
      content: {
        'application/json': { schema: successEnvelope(route.response) },
      },
    };
  }

  const errorContent = {
    'application/json': { schema: { $ref: '#/components/schemas/ApiError' } },
  };
  responses['400'] = { description: 'Validation error.', content: errorContent };
  if (route.requiresAuth) {
    responses['401'] = { description: 'Unauthenticated.', content: errorContent };
    responses['403'] = { description: 'Forbidden (role gate).', content: errorContent };
  }
  responses['404'] = { description: 'Not found.', content: errorContent };
  return responses;
}

/** Build the OpenAPI `parameters` array (path params + query params). */
function buildParameters(route: RouteDoc): JsonSchema[] {
  const params: JsonSchema[] = [];

  for (const p of route.params ?? []) {
    params.push({
      name: p.name,
      in: 'path',
      required: true,
      schema: toJsonSchema(p.schema),
      ...(p.description ? { description: p.description } : {}),
    });
  }

  if (route.query) {
    const querySchema = toJsonSchema(route.query);
    const props = (querySchema.properties as Record<string, JsonSchema> | undefined) ?? {};
    const required = new Set((querySchema.required as string[] | undefined) ?? []);
    for (const [name, schema] of Object.entries(props)) {
      params.push({
        name,
        in: 'query',
        required: required.has(name),
        schema,
      });
    }
  }

  return params;
}

/** Build the OpenAPI `requestBody` for one operation, if it has one. */
function buildRequestBody(route: RouteDoc): JsonSchema | undefined {
  if (route.multipart) {
    return {
      required: true,
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: {
              audio: { type: 'string', format: 'binary' },
            },
            required: ['audio'],
          },
        },
      },
    };
  }
  if (!route.body) return undefined;
  return {
    required: true,
    content: {
      'application/json': { schema: toJsonSchema(route.body) },
    },
  };
}

/**
 * Generate the full OpenAPI 3.1 document from the route manifest. Pure — takes
 * no I/O — so it can be called at boot, from a test, and from the CI diff
 * script alike.
 */
export function generateOpenApiSpec(): JsonSchema {
  const paths: Record<string, JsonSchema> = {};
  const tags = new Set<string>();

  for (const route of ROUTE_DOCS) {
    tags.add(route.tag);
    const operation: JsonSchema = {
      tags: [route.tag],
      summary: route.summary,
      operationId: operationId(route),
      responses: buildResponses(route),
    };

    const parameters = buildParameters(route);
    if (parameters.length > 0) operation.parameters = parameters;

    const requestBody = buildRequestBody(route);
    if (requestBody) operation.requestBody = requestBody;

    if (route.requiresAuth) operation.security = [{ bearerAuth: [] }];

    const pathItem = (paths[route.path] ??= {});
    pathItem[route.method] = operation;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'TheBrain (MNEMO) API',
      version: '0.1.0',
      description:
        'Personal memory OS — four verbs (capture · remember · inform · ask) over one ' +
        'Postgres-backed memory substrate. This spec is GENERATED from the `@thebrain/types` ' +
        'Zod schemas; do not hand-edit.',
    },
    servers: [{ url: '/', description: 'Same-origin.' }],
    tags: [...tags].map((name) => ({ name })),
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Access token issued by `/api/auth/login` or `/api/auth/refresh`.',
        },
      },
      schemas: {
        ApiError: toJsonSchema(apiErrorSchema),
      },
    },
    paths,
  };
}

/** A stable operationId, e.g. `get_api_memory_conversations_id`. */
function operationId(route: RouteDoc): string {
  const slug = route.path
    .replace(/[{}]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${route.method}_${slug}`;
}
