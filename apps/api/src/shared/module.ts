import type { Router } from 'express';

/**
 * The contract every feature module satisfies. The app composes a list of
 * these — adding a feature means writing a module and registering it, never
 * touching unrelated code. This is the modular-monolith seam: each module is
 * independently extractable into its own service later.
 */
export interface AppModule {
  /** Stable name, used in logs and health output. */
  name: string;
  /** Mount point, e.g. "/auth" → routes live under /api/auth. */
  basePath: string;
  /** The module's Express router. */
  router: Router;
}
