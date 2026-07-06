ALTER TABLE "memories" ADD COLUMN "superseded_by" uuid;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "merged_from" jsonb DEFAULT '[]'::jsonb NOT NULL;