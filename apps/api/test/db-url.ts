/**
 * Shared test-DB URL helper. Integration tests must never touch the dev
 * database, so we derive a dedicated `*_test` database on the same server.
 */

/** Derive a `<db>_test` URL from a base Postgres URL. */
export function deriveTestDatabaseUrl(base: string): string {
  const url = new URL(base);
  const dbName = url.pathname.replace(/^\//, '') || 'thebrain';
  url.pathname = `/${dbName.endsWith('_test') ? dbName : `${dbName}_test`}`;
  return url.toString();
}
