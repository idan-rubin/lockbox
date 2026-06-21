DROP TABLE "cvv_sessions";--> statement-breakpoint
ALTER TABLE "mandates" ADD COLUMN "card_id" uuid;--> statement-breakpoint
CREATE TABLE "reveal_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"mandate_id" uuid,
	"card_id" uuid,
	"event" text NOT NULL,
	"outcome" text NOT NULL,
	"reason" text,
	"token_hash_prefix" text,
	"requester_ip" text,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "reveal_events_tenant_created_idx" ON "reveal_events" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cards_one_default_idx" ON "cards" USING btree ("tenant_id","user_id") WHERE "cards"."is_default" = true;
