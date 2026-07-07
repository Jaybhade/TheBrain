import type { NextFunction, Request, Response } from 'express';
import type { UserRole } from '@thebrain/types';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../shared/http/api-error.js';
import { requireRole, roleSatisfies } from './auth.middleware.js';

/**
 * Pure, network-free tests for the role hierarchy behind `requireRole` (#252,
 * epic #90). The tier is `user < admin < superadmin`: a higher-ranked role
 * satisfies any lower-or-equal requirement, so `superadmin` implies `admin`,
 * while `admin` never satisfies a `superadmin`-only route.
 */

describe('roleSatisfies (pure predicate)', () => {
  it('superadmin satisfies an admin-gated route (hierarchy)', () => {
    expect(roleSatisfies('superadmin', ['admin'])).toBe(true);
  });

  it('admin does NOT satisfy a superadmin-only route', () => {
    expect(roleSatisfies('admin', ['superadmin'])).toBe(false);
  });

  it('user satisfies neither admin nor superadmin', () => {
    expect(roleSatisfies('user', ['admin'])).toBe(false);
    expect(roleSatisfies('user', ['superadmin'])).toBe(false);
  });

  it('each role satisfies its own tier', () => {
    expect(roleSatisfies('user', ['user'])).toBe(true);
    expect(roleSatisfies('admin', ['admin'])).toBe(true);
    expect(roleSatisfies('superadmin', ['superadmin'])).toBe(true);
  });

  it('superadmin also satisfies a user-gated route', () => {
    expect(roleSatisfies('superadmin', ['user'])).toBe(true);
    expect(roleSatisfies('admin', ['user'])).toBe(true);
  });

  it('satisfies when the held role clears any one of several required roles', () => {
    expect(roleSatisfies('admin', ['superadmin', 'user'])).toBe(true);
  });

  it('an unknown role satisfies nothing', () => {
    expect(roleSatisfies('root', ['user'])).toBe(false);
  });
});

/** Minimal Express double so we can drive the guard without a server. */
function invoke(role: UserRole | undefined, required: UserRole[]): Error | undefined {
  const req = { user: role ? { sub: 'u', email: 'e@x.io', role } : undefined } as unknown as Request;
  const next = vi.fn() as unknown as NextFunction;
  try {
    requireRole(...required)(req, {} as Response, next);
    return undefined;
  } catch (err) {
    return err as Error;
  }
}

describe('requireRole middleware', () => {
  it('passes a superadmin through an admin-gated route (existing callers keep working)', () => {
    expect(invoke('superadmin', ['admin'])).toBeUndefined();
  });

  it('passes an admin through an admin-gated route (existing behaviour unchanged)', () => {
    expect(invoke('admin', ['admin'])).toBeUndefined();
  });

  it('forbids an admin on a superadmin-only route', () => {
    const err = invoke('admin', ['superadmin']);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).statusCode).toBe(403);
  });

  it('forbids a plain user on an admin-gated route', () => {
    const err = invoke('user', ['admin']);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).statusCode).toBe(403);
  });

  it('rejects an unauthenticated request with 401', () => {
    const err = invoke(undefined, ['admin']);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).statusCode).toBe(401);
  });
});
