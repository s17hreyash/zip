-- Add dedicated ACCEPTANCE_TIMEOUT cancel/reject reason (distinct from UNPAID_TIMEOUT).
ALTER TYPE "cancel_reject_reason" ADD VALUE IF NOT EXISTS 'ACCEPTANCE_TIMEOUT';

-- Track PostgreSQL transaction ID on order_status_events so SSE safe-watermark cursors
-- never lose out-of-order committed events from overlapping transactions.
ALTER TABLE "order_status_events"
  ADD COLUMN "created_xid" xid8 NOT NULL DEFAULT pg_current_xact_id();

CREATE INDEX "order_status_events_cafe_id_created_xid_idx"
  ON "order_status_events"("cafe_id", "created_xid");
