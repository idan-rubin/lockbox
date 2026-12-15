UPDATE "cards" SET "is_default" = false WHERE "is_default" AND NOT "is_active";
--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_default_active" CHECK (not "cards"."is_default" or "cards"."is_active");