-- Milestone M7.6: Fast Table Service
-- 1. Table area grouping
ALTER TABLE "cafe_tables"
  ADD COLUMN "area" TEXT NOT NULL DEFAULT 'Main';

-- 2. Menu short codes (per-cafe unique when present) and favourites
ALTER TABLE "menu_items"
  ADD COLUMN "short_code" TEXT,
  ADD COLUMN "is_favourite" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "menu_items_cafe_short_code_key"
  ON "menu_items" ("cafe_id", "short_code")
  WHERE "short_code" IS NOT NULL;

-- 3. Print bill first, settle later tracking on table sessions
ALTER TABLE "table_sessions"
  ADD COLUMN "bill_printed_at" TIMESTAMPTZ(6);

-- 4. Incremental KOT printing and pre-bill item removal/reduction
ALTER TABLE "order_items"
  ADD COLUMN "removed_quantity" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "kot_printed_at" TIMESTAMPTZ(6);

ALTER TABLE "order_items"
  ADD CONSTRAINT "order_items_removed_qty_chk"
  CHECK ("removed_quantity" >= 0 AND "removed_quantity" <= "quantity");
