-- M7.9 (Phase b): Expenses with categories, Vendors, Vendor Bills & Part Payments,
-- plus drawer_cash_out_paise tracking on day_end_closings.
-- Composite (cafe_id, id) FKs prevent cross-cafe references at the database level.
-- Existing rows are NOT modified.

DO $$ BEGIN
  CREATE TYPE "expense_payment_method" AS ENUM ('CASH', 'UPI', 'CARD', 'BANK');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "entry_status" AS ENUM ('ACTIVE', 'CANCELLED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "day_end_closings"
  ADD COLUMN IF NOT EXISTS "drawer_cash_out_paise" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "expense_categories" (
  "id" UUID NOT NULL,
  "cafe_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "is_default" BOOLEAN NOT NULL DEFAULT false,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_categories_cafe_id_id_key" UNIQUE ("cafe_id", "id"),
  CONSTRAINT "expense_categories_cafe_id_name_key" UNIQUE ("cafe_id", "name"),
  CONSTRAINT "expense_categories_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "expenses" (
  "id" UUID NOT NULL,
  "cafe_id" UUID NOT NULL,
  "category_id" UUID NOT NULL,
  "expense_date" DATE NOT NULL,
  "amount_paise" INTEGER NOT NULL CHECK ("amount_paise" > 0),
  "payment_method" "expense_payment_method" NOT NULL,
  "from_cash_drawer" BOOLEAN NOT NULL DEFAULT false,
  "note" TEXT,
  "status" "entry_status" NOT NULL DEFAULT 'ACTIVE',
  "cancel_reason" TEXT,
  "cancelled_at" TIMESTAMPTZ(6),
  "cancelled_by_user_id" UUID,
  "created_by_user_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "expenses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expenses_cafe_id_id_key" UNIQUE ("cafe_id", "id"),
  CONSTRAINT "expenses_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "expenses_cafe_id_category_id_fkey" FOREIGN KEY ("cafe_id", "category_id") REFERENCES "expense_categories"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "expenses_cafe_id_expense_date_idx" ON "expenses"("cafe_id", "expense_date");

CREATE TABLE IF NOT EXISTS "vendors" (
  "id" UUID NOT NULL,
  "cafe_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "phone" TEXT,
  "notes" TEXT,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vendors_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "vendors_cafe_id_id_key" UNIQUE ("cafe_id", "id"),
  CONSTRAINT "vendors_cafe_id_name_key" UNIQUE ("cafe_id", "name"),
  CONSTRAINT "vendors_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "vendor_bills" (
  "id" UUID NOT NULL,
  "cafe_id" UUID NOT NULL,
  "vendor_id" UUID NOT NULL,
  "category_id" UUID NOT NULL,
  "bill_date" DATE NOT NULL,
  "bill_number" TEXT,
  "amount_paise" INTEGER NOT NULL CHECK ("amount_paise" > 0),
  "note" TEXT,
  "status" "entry_status" NOT NULL DEFAULT 'ACTIVE',
  "cancel_reason" TEXT,
  "cancelled_at" TIMESTAMPTZ(6),
  "cancelled_by_user_id" UUID,
  "created_by_user_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vendor_bills_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "vendor_bills_cafe_id_id_key" UNIQUE ("cafe_id", "id"),
  CONSTRAINT "vendor_bills_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "vendor_bills_cafe_id_vendor_id_fkey" FOREIGN KEY ("cafe_id", "vendor_id") REFERENCES "vendors"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "vendor_bills_cafe_id_category_id_fkey" FOREIGN KEY ("cafe_id", "category_id") REFERENCES "expense_categories"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "vendor_bills_cafe_id_bill_date_idx" ON "vendor_bills"("cafe_id", "bill_date");
CREATE INDEX IF NOT EXISTS "vendor_bills_cafe_id_vendor_id_idx" ON "vendor_bills"("cafe_id", "vendor_id");

CREATE TABLE IF NOT EXISTS "vendor_bill_payments" (
  "id" UUID NOT NULL,
  "cafe_id" UUID NOT NULL,
  "vendor_bill_id" UUID NOT NULL,
  "paid_date" DATE NOT NULL,
  "amount_paise" INTEGER NOT NULL CHECK ("amount_paise" > 0),
  "payment_method" "expense_payment_method" NOT NULL,
  "from_cash_drawer" BOOLEAN NOT NULL DEFAULT false,
  "reference" TEXT,
  "note" TEXT,
  "status" "entry_status" NOT NULL DEFAULT 'ACTIVE',
  "cancel_reason" TEXT,
  "cancelled_at" TIMESTAMPTZ(6),
  "cancelled_by_user_id" UUID,
  "created_by_user_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vendor_bill_payments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "vendor_bill_payments_cafe_id_id_key" UNIQUE ("cafe_id", "id"),
  CONSTRAINT "vendor_bill_payments_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "vendor_bill_payments_cafe_id_vendor_bill_id_fkey" FOREIGN KEY ("cafe_id", "vendor_bill_id") REFERENCES "vendor_bills"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "vendor_bill_payments_cafe_id_paid_date_idx" ON "vendor_bill_payments"("cafe_id", "paid_date");
CREATE INDEX IF NOT EXISTS "vendor_bill_payments_cafe_id_vendor_bill_id_idx" ON "vendor_bill_payments"("cafe_id", "vendor_bill_id");
