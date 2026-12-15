ALTER TABLE "cards" ADD COLUMN "metadata_ref" text;--> statement-breakpoint
-- Enforce new writes immediately. The API seals existing rows before serving requests.
ALTER TABLE "cards" ADD CONSTRAINT "cards_no_plaintext_metadata" CHECK (num_nonnulls("cards"."cardholder_name", "cards"."email", "cards"."billing_line1", "cards"."billing_city", "cards"."billing_state", "cards"."billing_zip", "cards"."billing_country") = 0) NOT VALID;
