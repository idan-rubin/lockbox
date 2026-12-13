-- Enforce the relationship on new writes without scanning old tokens. Any orphan left by an
-- earlier purge still expires and is removed by the ordinary token retention job.
ALTER TABLE "reveal_tokens" ADD CONSTRAINT "reveal_tokens_mandate_id_mandates_id_fk"
  FOREIGN KEY ("mandate_id") REFERENCES "mandates" ("id") NOT VALID;
