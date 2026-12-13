-- A revocation or status change must survive a failure of the audit writer. Keep the
-- original event until delivery, using the same UUID for each attempt.
CREATE TABLE "pending_admin_audits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "event" text NOT NULL,
  "reason" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL
);
