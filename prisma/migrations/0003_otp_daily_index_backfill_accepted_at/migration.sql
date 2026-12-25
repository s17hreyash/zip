-- Index for rolling 24h per-phone global OTP cap across all cafes.
CREATE INDEX "whatsapp_otp_challenges_phone_normalized_created_at_idx"
  ON "whatsapp_otp_challenges"("phone_normalized", "created_at");

-- Backfill accepted_at for previously active memberships so reactivation checks stay consistent.
UPDATE "cafe_memberships"
  SET "accepted_at" = "created_at"
  WHERE "status" = 'ACTIVE' AND "accepted_at" IS NULL;
