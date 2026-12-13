ALTER TABLE "reveal_events" ALTER COLUMN "tenant_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "reveal_events" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "reveal_events" ADD COLUMN "presented_user_id" text;--> statement-breakpoint
ALTER TABLE "reveal_events" ADD COLUMN "actor" text;