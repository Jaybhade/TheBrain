import {
  boolean,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';
import type { MemoryLink } from '@thebrain/types';

/**
 * Drizzle schema — the single Postgres store behind the API.
 * Columns are snake_case in the DB; repositories map them to the camelCase
 * `@thebrain/types` contracts. Embeddings use pgvector (1024 dims).
 */

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  displayName: text('display_name').notNull(),
  role: text('role').notNull().default('user'),
  passwordHash: text('password_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const memories = pgTable('memories', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  status: text('status').notNull(),
  source: text('source').notNull(),
  rawText: text('raw_text').notNull(),
  text: text('text').notNull(),
  heat: real('heat').notNull(),
  tier: text('tier').notNull(),
  salience: real('salience').notNull(),
  accessCount: integer('access_count').notNull().default(0),
  entities: jsonb('entities').$type<string[]>().notNull().default([]),
  tags: jsonb('tags').$type<string[]>().notNull().default([]),
  links: jsonb('links').$type<MemoryLink[]>().notNull().default([]),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  isPrivate: boolean('is_private').notNull().default(false),
  version: integer('version').notNull().default(1),
  embedding: vector('embedding', { dimensions: 1024 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
});

export const refreshTokens = pgTable('refresh_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type UserRow = typeof users.$inferSelect;
export type MemoryRow = typeof memories.$inferSelect;
export type RefreshTokenRow = typeof refreshTokens.$inferSelect;
