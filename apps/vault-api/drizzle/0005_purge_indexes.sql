CREATE INDEX IF NOT EXISTS "reveal_tokens_expires_idx" ON "reveal_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reveal_tokens_mandate_idx" ON "reveal_tokens" USING btree ("mandate_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reveal_tokens_card_idx" ON "reveal_tokens" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mandates_created_idx" ON "mandates" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mandates_card_idx" ON "mandates" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cards_inactive_updated_idx" ON "cards" USING btree ("updated_at") WHERE "cards"."is_active" = false;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reveal_events_created_idx" ON "reveal_events" USING btree ("created_at");
