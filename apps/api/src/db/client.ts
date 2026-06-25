import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from '../config/env.js';
import * as schema from './schema.js';

/**
 * The single Postgres connection (postgres.js) and the Drizzle instance built
 * on top of it. Everything that touches the database imports `db` from here.
 */
export const sql = postgres(env.DATABASE_URL, { max: 10 });

export const db = drizzle(sql, { schema });

export type Database = typeof db;
