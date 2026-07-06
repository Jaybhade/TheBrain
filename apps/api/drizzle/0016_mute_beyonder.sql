CREATE TABLE "topic_feedback" (
	"user_id" uuid NOT NULL,
	"topic" text NOT NULL,
	"multiplier" real DEFAULT 1 NOT NULL,
	"dismissal_count" integer DEFAULT 0 NOT NULL,
	"muted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "topic_feedback_user_id_topic_pk" PRIMARY KEY("user_id","topic")
);
--> statement-breakpoint
ALTER TABLE "topic_feedback" ADD CONSTRAINT "topic_feedback_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "topic_feedback_user_idx" ON "topic_feedback" USING btree ("user_id");