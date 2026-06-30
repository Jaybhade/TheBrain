ALTER TABLE "notifications" ADD COLUMN "delivery_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_delivery_key_idx" ON "notifications" USING btree ("delivery_key");