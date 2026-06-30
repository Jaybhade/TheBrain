ALTER TABLE "users" ADD COLUMN "monthly_budget_usd" real DEFAULT 1000 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "spend_usd" real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "budget_reset_at" timestamp with time zone DEFAULT now() NOT NULL;