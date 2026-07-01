-- Keyword doorway β (#136, ADR-0004 §05.3 / §11.4): the FTS surface.
-- HAND-WRITTEN — Drizzle has no first-class `tsvector` / generated-column type,
-- so this is not emitted from schema.ts (see the NOTE on the `memories` table).
--
-- Adds ONLY the FTS piece:
--   1. a STORED generated `tsvector` over coalesce(summary,'') || ' ' || coalesce(text,'')
--      in the built-in `english` config (ADR-0004 open-Q 3), and
--   2. a GIN index over it for `@@ websearch_to_tsquery(...)` + `ts_rank_cd`.
--
-- It does NOT re-create `pg_trgm` or the trigram GIN indexes — migration 0001
-- already ran `CREATE EXTENSION IF NOT EXISTS pg_trgm` and created
-- `memories_text_trgm` / `memories_summary_trgm` (`gin_trgm_ops`). The trigram
-- fuzzy fallback (`reyez` → `Reyes`) reuses those; re-creating them here would be
-- redundant index drift on the shared `*_test` DB.
ALTER TABLE "memories" ADD COLUMN IF NOT EXISTS "search_tsv" tsvector
  GENERATED ALWAYS AS (to_tsvector('english', coalesce("summary", '') || ' ' || coalesce("text", ''))) STORED;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "memories_search_tsv_gin" ON "memories" USING gin ("search_tsv");
