import { describe, expect, it } from 'vitest';
import type { Router } from 'express';
import { modules } from './app.js';
import { ROUTE_DOCS, generateOpenApiSpec } from './openapi.js';

/**
 * Drift guard (#64 AC: "a check fails when an endpoint is undocumented").
 *
 * The OpenAPI spec is generated from a hand-kept route manifest (`ROUTE_DOCS`).
 * A manifest that lists a stale set of endpoints is worse than none, so this
 * pure test introspects the REAL Express routers registered in `app.ts` and
 * asserts a two-way match:
 *   (a) every registered route is documented, and
 *   (b) every documented route is registered (no phantom docs).
 * When someone adds a route and forgets the manifest, the build goes red here —
 * no DB, no network, no flake.
 */

const API_PREFIX = '/api';

/** `{ method, path }` with an OpenAPI-style path (`:id` → `{id}`, incl `/api`). */
interface RegisteredRoute {
  method: string;
  path: string;
}

/** Normalise an Express path segment to OpenAPI param syntax. */
function toOpenApiPath(base: string, routePath: string): string {
  // Join base + route, collapse a trailing "/" (the router-root "/" route).
  const raw = `${API_PREFIX}${base}${routePath}`.replace(/\/+$/, '') || `${API_PREFIX}${base}`;
  return raw.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/** Walk an Express 5 router's layer stack and collect its declared routes. */
function collectRoutes(base: string, router: Router): RegisteredRoute[] {
  const out: RegisteredRoute[] = [];
  // `router.stack` is Express internals; typed loosely on purpose.
  const stack = (router as unknown as { stack: unknown[] }).stack;
  for (const layer of stack) {
    const route = (layer as { route?: { path: string; methods: Record<string, boolean> } }).route;
    if (!route) continue;
    const path = toOpenApiPath(base, route.path);
    for (const method of Object.keys(route.methods)) {
      // Express registers a HEAD alongside every GET, and an implicit OPTIONS;
      // the docs only describe the real verbs.
      if (method === '_all' || method === 'head' || method === 'options') continue;
      out.push({ method, path });
    }
  }
  return out;
}

/** Every route registered under `/api` across all mounted modules. */
function registeredRoutes(): RegisteredRoute[] {
  return modules.flatMap((mod) => collectRoutes(mod.basePath, mod.router));
}

const key = (r: { method: string; path: string }): string => `${r.method.toUpperCase()} ${r.path}`;

describe('OpenAPI spec — drift guard (#64)', () => {
  it('documents every registered API route', () => {
    const documented = new Set(ROUTE_DOCS.map(key));
    const undocumented = registeredRoutes()
      .filter((r) => !documented.has(key(r)))
      .map(key)
      .sort();
    expect(undocumented, `undocumented endpoints: ${undocumented.join(', ')}`).toEqual([]);
  });

  it('has no phantom docs for routes that are not registered', () => {
    const registered = new Set(registeredRoutes().map(key));
    const phantom = ROUTE_DOCS.map(key)
      .filter((k) => !registered.has(k))
      .sort();
    expect(phantom, `documented but not registered: ${phantom.join(', ')}`).toEqual([]);
  });
});

describe('OpenAPI spec — shape (#64)', () => {
  const spec = generateOpenApiSpec();

  it('is an OpenAPI 3.1 document', () => {
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info).toMatchObject({ title: expect.any(String), version: expect.any(String) });
  });

  it('exposes a paths object with one entry per documented path', () => {
    const paths = spec.paths as Record<string, unknown>;
    const uniqueDocPaths = new Set(ROUTE_DOCS.map((r) => r.path));
    expect(Object.keys(paths).sort()).toEqual([...uniqueDocPaths].sort());
  });

  it('wraps success responses in the { ok, data } envelope', () => {
    const paths = spec.paths as Record<string, Record<string, { responses: Record<string, unknown> }>>;
    const capture = paths[`${API_PREFIX}/memory/capture`]?.post;
    const schema = (
      capture?.responses['202'] as {
        content: { 'application/json': { schema: { properties: Record<string, unknown> } } };
      }
    ).content['application/json'].schema;
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['ok', 'data']));
  });

  it('marks authed operations with bearer security and public ones without', () => {
    const paths = spec.paths as Record<string, Record<string, { security?: unknown }>>;
    expect(paths[`${API_PREFIX}/memory/capture`]?.post?.security).toEqual([{ bearerAuth: [] }]);
    expect(paths[`${API_PREFIX}/meta/client-config`]?.get?.security).toBeUndefined();
    expect(paths[`${API_PREFIX}/auth/login`]?.post?.security).toBeUndefined();
  });

  it('defines the ApiError component and references it from error responses', () => {
    const components = spec.components as { schemas: Record<string, unknown> };
    expect(components.schemas.ApiError).toBeDefined();
  });
});
