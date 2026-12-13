ALTER TABLE "api_keys" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "allowed_cidrs" text;--> statement-breakpoint
INSERT INTO tenants (id, name) SELECT DISTINCT tenant_id, tenant_id::text FROM api_keys ON CONFLICT (id) DO NOTHING;