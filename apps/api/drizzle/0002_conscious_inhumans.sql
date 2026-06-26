ALTER TABLE "memories" ADD COLUMN "idempotency_key" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "memories_user_idempotency_key_idx" ON "memories" USING btree ("user_id","idempotency_key");