CREATE TABLE "consolidation_run" (
	"user_id" uuid NOT NULL,
	"night" text NOT NULL,
	"outcome" text NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"incident" boolean DEFAULT false NOT NULL,
	"error" text,
	"resumed_from" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consolidation_run_user_id_night_pk" PRIMARY KEY("user_id","night")
);
--> statement-breakpoint
ALTER TABLE "consolidation_run" ADD CONSTRAINT "consolidation_run_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "consolidation_run_user_idx" ON "consolidation_run" USING btree ("user_id");