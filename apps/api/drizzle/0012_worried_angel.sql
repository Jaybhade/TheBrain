ALTER TABLE "users" ADD COLUMN "user_freq_norm" real;--> statement-breakpoint
CREATE INDEX "ix_mo_user_heat_at" ON "memories" USING btree ("user_id","heat_at") WHERE status = 'active';