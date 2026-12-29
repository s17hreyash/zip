-- Add DINE_IN channel for staff-created table orders.
-- TABLE_QR remains exclusively for customer-placed QR orders.
-- Existing rows are NOT rewritten.
ALTER TYPE "order_channel" ADD VALUE IF NOT EXISTS 'DINE_IN';
