import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { db, sql } from './client.js';
import { logger } from '../shared/logger.js';

/**
 * Applies all pending Drizzle migrations. Called on API boot (before the
 * server listens) and exposed as the `db:migrate` script. The `drizzle/`
 * folder sits at the package root, two levels up from this file's source dir.
 */
const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), '../../drizzle');

export async function runMigrations(): Promise<void> {
  logger.info('Running database migrations…');
  await migrate(db, { migrationsFolder });
  logger.info('Database migrations up to date');
}

// Allow running standalone: `node dist/db/migrate.js` / `tsx src/db/migrate.ts`.
if (import.meta.url === `file://${process.argv[1]}`) {
  runMigrations()
    .then(() => sql.end())
    .then(() => process.exit(0))
    .catch((error) => {
      logger.error(error, 'Migration failed');
      process.exit(1);
    });
}
