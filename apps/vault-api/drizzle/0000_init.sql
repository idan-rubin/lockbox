CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"key_hash" text NOT NULL,
	"mode" text DEFAULT 'live' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"allowed_cidrs" text
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"vault_ref" text NOT NULL,
	"last4" text NOT NULL,
	"brand" text NOT NULL,
	"exp_month" integer NOT NULL,
	"exp_year" integer NOT NULL,
	"cardholder_name" text,
	"email" text,
	"billing_line1" text,
	"billing_city" text,
	"billing_state" text,
	"billing_zip" text,
	"billing_country" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mandates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"card_id" uuid,
	"product" text NOT NULL,
	"price" numeric(15, 2) NOT NULL,
	"currency" text NOT NULL,
	"merchant" text NOT NULL,
	"merchant_link" text NOT NULL,
	"product_description" text NOT NULL,
	"mode" text NOT NULL,
	"request_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pending_admin_audits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"event" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reveal_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid,
	"user_id" text,
	"mandate_id" uuid,
	"card_id" uuid,
	"event" text NOT NULL,
	"outcome" text NOT NULL,
	"reason" text,
	"token_hash_prefix" text,
	"requester_ip" text,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"presented_user_id" text,
	"actor" text
);
--> statement-breakpoint
CREATE TABLE "reveal_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"key_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"mandate_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reveal_tokens" ADD CONSTRAINT "reveal_tokens_key_id_api_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reveal_tokens" ADD CONSTRAINT "reveal_tokens_mandate_id_mandates_id_fk" FOREIGN KEY ("mandate_id") REFERENCES "public"."mandates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_key_hash_idx" ON "api_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX "cards_tenant_user_idx" ON "cards" USING btree ("tenant_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cards_one_default_idx" ON "cards" USING btree ("tenant_id","user_id") WHERE "cards"."is_default" = true;--> statement-breakpoint
CREATE INDEX "cards_inactive_updated_idx" ON "cards" USING btree ("updated_at") WHERE "cards"."is_active" = false;--> statement-breakpoint
CREATE INDEX "mandates_created_idx" ON "mandates" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "mandates_card_idx" ON "mandates" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX "reveal_events_tenant_created_idx" ON "reveal_events" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "reveal_events_created_idx" ON "reveal_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "reveal_tokens_expires_idx" ON "reveal_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "reveal_tokens_mandate_idx" ON "reveal_tokens" USING btree ("mandate_id");--> statement-breakpoint
CREATE INDEX "reveal_tokens_card_idx" ON "reveal_tokens" USING btree ("card_id");