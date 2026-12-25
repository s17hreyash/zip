-- Store canonical request hash for idempotency conflict detection (409 on reused key with different order).
ALTER TABLE "orders"
  ADD COLUMN "idempotency_request_hash" TEXT;
