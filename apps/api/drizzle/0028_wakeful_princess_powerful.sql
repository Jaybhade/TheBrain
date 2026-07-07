CREATE TABLE "feature_flags" (
	"key" text PRIMARY KEY NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"variants" text[] DEFAULT '{}'::text[] NOT NULL,
	"rollout_pct" integer DEFAULT 0 NOT NULL,
	"allowlist" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid
);
--> statement-breakpoint
CREATE TABLE "flag_exposures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"flag_key" text NOT NULL,
	"variant" text,
	"first_exposed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "feature_flags" ADD CONSTRAINT "feature_flags_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_exposures" ADD CONSTRAINT "flag_exposures_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "flag_exposures_user_flag_idx" ON "flag_exposures" USING btree ("user_id","flag_key");--> statement-breakpoint
CREATE INDEX "flag_exposures_flag_idx" ON "flag_exposures" USING btree ("flag_key");--> statement-breakpoint
-- Seed the ONE known flag server-side code references (#264, issue step 6): the
-- INFORM-feed feedback-copy A/B. Disabled by default so a fresh install behaves
-- exactly as before (control copy for everyone) until an operator flips it on.
INSERT INTO "feature_flags" ("key", "description", "enabled", "variants", "rollout_pct", "allowlist")
VALUES ('inform.feedbackCopy', 'INFORM-feed feedback-prompt copy A/B (#264): control vs. a warmer prompt.', false, '{"control","warm"}'::text[], 0, '{}'::uuid[])
ON CONFLICT ("key") DO NOTHING;