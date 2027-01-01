-- Prevent duplicate saves on expenses, vendor bills, and vendor bill payments.
-- Unique per (cafe_id, idempotency_key) enforced by PostgreSQL.
-- Nullable so existing rows remain untouched.

ALTER TABLE "expenses"
  ADD COLUMN IF NOT EXISTS "idempotency_key" UUID,
  ADD COLUMN IF NOT EXISTS "request_hash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "expenses_cafe_id_idempotency_key_key"
  ON "expenses"("cafe_id", "idempotency_key");

ALTER TABLE "vendor_bills"
  ADD COLUMN IF NOT EXISTS "idempotency_key" UUID,
  ADD COLUMN IF NOT EXISTS "request_hash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "vendor_bills_cafe_id_idempotency_key_key"
  ON "vendor_bills"("cafe_id", "idempotency_key");

ALTER TABLE "vendor_bill_payments"
  ADD COLUMN IF NOT EXISTS "idempotency_key" UUID,
  ADD COLUMN IF NOT EXISTS "request_hash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "vendor_bill_payments_cafe_id_idempotency_key_key"
  ON "vendor_bill_payments"("cafe_id", "idempotency_key");
