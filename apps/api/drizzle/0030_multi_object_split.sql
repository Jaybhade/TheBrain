ALTER TABLE "memories" ADD COLUMN "parent_capture" uuid;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "origin_text" text;--> statement-breakpoint
CREATE INDEX "ix_mo_user_parent_capture" ON "memories" USING btree ("user_id","parent_capture");