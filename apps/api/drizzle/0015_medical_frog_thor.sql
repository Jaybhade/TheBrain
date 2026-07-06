CREATE TABLE "consolidation_progress" (
	"user_id" uuid NOT NULL,
	"night" text NOT NULL,
	"last_completed_job" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consolidation_progress_user_id_night_pk" PRIMARY KEY("user_id","night")
);
--> statement-breakpoint
ALTER TABLE "consolidation_progress" ADD CONSTRAINT "consolidation_progress_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "consolidation_progress_user_idx" ON "consolidation_progress" USING btree ("user_id");