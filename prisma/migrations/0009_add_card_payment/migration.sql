-- M7.7: Add CARD payment method (manual record only; no card details stored).
-- Also track expected_card_paise separately in day_end_closings.
-- Existing rows are NOT rewritten and default to expected_card_paise = 0.
ALTER TYPE "payment_method" ADD VALUE IF NOT EXISTS 'CARD';

ALTER TABLE "day_end_closings"
  ADD COLUMN IF NOT EXISTS "expected_card_paise" INTEGER NOT NULL DEFAULT 0;
