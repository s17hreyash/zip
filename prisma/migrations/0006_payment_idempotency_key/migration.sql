-- Add optional idempotency_key to payments for safe Wi-Fi retry deduplication (API_SPECIFICATION.md §2.8).
ALTER TABLE "payments"
  ADD COLUMN "idempotency_key" UUID;

CREATE UNIQUE INDEX "payments_cafe_idempotency_key_key"
  ON "payments"("cafe_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;
