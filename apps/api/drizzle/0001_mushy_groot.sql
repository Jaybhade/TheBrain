CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
ALTER TABLE "memories" RENAME COLUMN "expires_at" TO "ttl_at";--> statement-breakpoint
ALTER TABLE "memories" ALTER COLUMN "salience" SET DEFAULT 0.5;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "encode_state" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "confidence" real DEFAULT 0.7 NOT NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "raw_ref" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "provenance" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "type_attrs" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
-- § 11.4 indexes — the useful ones, added now.
-- Recency timeline.
CREATE INDEX IF NOT EXISTS "memories_user_created_idx" ON "memories" ("user_id", "created_at" DESC);--> statement-breakpoint
-- Soft-expiry sweep (only rows that can expire).
CREATE INDEX IF NOT EXISTS "memories_user_ttl_idx" ON "memories" ("user_id", "ttl_at") WHERE "ttl_at" IS NOT NULL;--> statement-breakpoint
-- Hottest-first ranking.
CREATE INDEX IF NOT EXISTS "memories_user_heat_idx" ON "memories" ("user_id", "heat" DESC);--> statement-breakpoint
-- Provenance containment / path queries.
CREATE INDEX IF NOT EXISTS "memories_provenance_gin" ON "memories" USING gin ("provenance" jsonb_path_ops);--> statement-breakpoint
-- Fuzzy text match on the raw text and the structured summary (pg_trgm).
CREATE INDEX IF NOT EXISTS "memories_text_trgm" ON "memories" USING gin ("text" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "memories_summary_trgm" ON "memories" USING gin ("summary" gin_trgm_ops);--> statement-breakpoint
-- Tier-migration scan over active, colder-but-still-online tiers.
CREATE INDEX IF NOT EXISTS "memories_migration_idx" ON "memories" ("user_id", "tier", "heat") WHERE "status" = 'active' AND "tier" IN ('warm', 'cool', 'cold');--> statement-breakpoint
-- Active memories filtered by type.
CREATE INDEX IF NOT EXISTS "memories_user_type_active_idx" ON "memories" ("user_id", "type") WHERE "status" = 'active';--> statement-breakpoint
-- Active recency timeline.
CREATE INDEX IF NOT EXISTS "memories_user_created_active_idx" ON "memories" ("user_id", "created_at" DESC) WHERE "status" = 'active';