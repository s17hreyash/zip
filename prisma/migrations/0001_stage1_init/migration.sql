-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "staff_role" AS ENUM ('OWNER', 'MANAGER', 'BARISTA_STAFF');

-- CreateEnum
CREATE TYPE "cafe_online_status" AS ENUM ('ONLINE', 'OFFLINE');

-- CreateEnum
CREATE TYPE "device_type" AS ENUM ('POS_COUNTER', 'KITCHEN_DISPLAY', 'SHARED_POS_KITCHEN');

-- CreateEnum
CREATE TYPE "device_status" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "printer_transport" AS ENUM ('LAN_TCP', 'USB', 'BLUETOOTH', 'BROWSER_FALLBACK');

-- CreateEnum
CREATE TYPE "printer_role" AS ENUM ('RECEIPT', 'KOT', 'BOTH');

-- CreateEnum
CREATE TYPE "printer_support_status" AS ENUM ('CERTIFIED', 'UNTESTED_FALLBACK');

-- CreateEnum
CREATE TYPE "tax_pricing_mode" AS ENUM ('INCLUSIVE', 'EXCLUSIVE');

-- CreateEnum
CREATE TYPE "order_channel" AS ENUM ('COUNTER', 'TAKEAWAY', 'TABLE_QR', 'PRE_ARRIVAL', 'DELIVERY');

-- CreateEnum
CREATE TYPE "order_status" AS ENUM ('PENDING_ACK', 'EXPIRED', 'PENDING_ACCEPTANCE', 'NOT_YET', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY', 'COMPLETED', 'CANCELLED', 'REJECTED');

-- CreateEnum
CREATE TYPE "payment_status" AS ENUM ('UNPAID', 'PENDING_VERIFICATION', 'PARTIALLY_PAID', 'PAID', 'FAILED', 'VOIDED', 'WAIVED', 'REFUND_PENDING', 'REFUNDED');

-- CreateEnum
CREATE TYPE "payment_method" AS ENUM ('CASH', 'UPI');

-- CreateEnum
CREATE TYPE "discount_type" AS ENUM ('FLAT_PAISE', 'PERCENT_BPS');

-- CreateEnum
CREATE TYPE "cancel_reject_reason" AS ENUM ('CUSTOMER_CANCELLED', 'STAFF_REJECTED', 'OUT_OF_STOCK', 'UNPAID_TIMEOUT', 'DELIVERY_UNAVAILABLE', 'CAFE_DEVICE_NO_ACK', 'SPOILAGE', 'OTHER');

-- CreateEnum
CREATE TYPE "phone_verification_status" AS ENUM ('VERIFIED_WHATSAPP', 'UNVERIFIED_COUNTER', 'ANONYMIZED');

-- CreateEnum
CREATE TYPE "consent_purpose" AS ENUM ('TRANSACTIONAL_WHATSAPP', 'MARKETING_OPT_IN', 'FEEDBACK_CONTACT_OPT_IN', 'LIVE_LOCATION_SESSION');

-- CreateEnum
CREATE TYPE "feedback_rating" AS ENUM ('POOR', 'OKAY', 'LOVED');

-- CreateEnum
CREATE TYPE "sync_batch_status" AS ENUM ('PROCESSING', 'COMPLETED', 'COMPLETED_WITH_FLAGS');

-- CreateEnum
CREATE TYPE "mismatch_reason" AS ENUM ('PRICE_DIFF', 'TAX_DIFF', 'STALE_MENU_VERSION', 'UNKNOWN_MENU_VERSION', 'ITEM_NOT_FOUND', 'DISCOUNT_LIMIT_EXCEEDED');

-- CreateEnum
CREATE TYPE "table_session_close_reason" AS ENUM ('ALL_ORDERS_SETTLED', 'IDLE_TIMEOUT', 'STAFF_CLOSED', 'NEW_SESSION_REPLACED');

-- CreateEnum
CREATE TYPE "day_end_status" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "notification_channel" AS ENUM ('WHATSAPP', 'WEB_STATUS');

-- CreateEnum
CREATE TYPE "notification_status" AS ENUM ('PENDING', 'SENT', 'FAILED', 'DEAD_LETTER');

-- CreateEnum
CREATE TYPE "erasure_status" AS ENUM ('REQUESTED', 'VERIFIED', 'COMPLETED', 'REJECTED');

-- CreateTable
CREATE TABLE "cafes" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "invoice_cafe_code" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "phone" TEXT,
    "address" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "gstin" TEXT,
    "online_status" "cafe_online_status" NOT NULL DEFAULT 'OFFLINE',
    "last_device_heartbeat_at" TIMESTAMPTZ(6),
    "manual_offline_override" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "cafes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cafe_settings" (
    "cafe_id" UUID NOT NULL,
    "pay_at_pickup_enabled" BOOLEAN NOT NULL DEFAULT true,
    "direct_delivery_enabled" BOOLEAN NOT NULL DEFAULT false,
    "delivery_fee_paise" INTEGER NOT NULL DEFAULT 0,
    "upi_id" TEXT,
    "upi_payee_name" TEXT,
    "tax_enabled" BOOLEAN NOT NULL DEFAULT false,
    "tax_pricing_mode" "tax_pricing_mode" NOT NULL DEFAULT 'INCLUSIVE',
    "default_gst_bps" INTEGER NOT NULL DEFAULT 500,
    "invoice_number_pattern" TEXT NOT NULL DEFAULT '{CAFE2}{DEV2}/{FY4}/{SEQ6}',
    "offline_heartbeat_timeout_sec" INTEGER NOT NULL DEFAULT 60,
    "device_ack_timeout_sec" INTEGER NOT NULL DEFAULT 60,
    "delivery_accept_timeout_sec" INTEGER NOT NULL DEFAULT 600,
    "prearrival_prep_buffer_min" INTEGER NOT NULL DEFAULT 2,
    "noshow_grace_min" INTEGER NOT NULL DEFAULT 30,
    "table_session_settled_close_min" INTEGER NOT NULL DEFAULT 15,
    "table_session_idle_close_min" INTEGER NOT NULL DEFAULT 120,
    "suspicious_unpaid_order_limit" INTEGER NOT NULL DEFAULT 3,
    "suspicious_order_value_paise" INTEGER NOT NULL DEFAULT 200000,
    "regular_visit_threshold_30d" INTEGER NOT NULL DEFAULT 4,
    "visit_grouping_window_min" INTEGER NOT NULL DEFAULT 60,
    "receipt_qr_valid_hours" INTEGER NOT NULL DEFAULT 48,
    "offline_pin_window_hours" INTEGER NOT NULL DEFAULT 72,
    "offline_idle_lock_min" INTEGER NOT NULL DEFAULT 15,
    "counter_phone_warn_per_day" INTEGER NOT NULL DEFAULT 5,
    "max_staff_discount_bps" INTEGER NOT NULL DEFAULT 0,
    "max_manager_discount_bps" INTEGER NOT NULL DEFAULT 1500,
    "max_manager_discount_paise" INTEGER NOT NULL DEFAULT 50000,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "cafe_settings_pkey" PRIMARY KEY ("cafe_id")
);

-- CreateTable
CREATE TABLE "cafe_operating_hours" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "day_of_week" SMALLINT NOT NULL,
    "is_closed" BOOLEAN NOT NULL DEFAULT false,
    "open_time_local" TIME(0),
    "close_time_local" TIME(0),

    CONSTRAINT "cafe_operating_hours_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT,
    "phone_normalized" TEXT,
    "full_name" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cafe_memberships" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "staff_role" NOT NULL,
    "permissions_json" JSONB NOT NULL DEFAULT '{}',
    "offline_pin_enabled" BOOLEAN NOT NULL DEFAULT false,
    "offline_pin_hash" TEXT,
    "pin_version" INTEGER NOT NULL DEFAULT 1,
    "pin_locked_offline_until_reset" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "cafe_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "active_cafe_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "device_id" UUID,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "password_reset_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "cafe_id" UUID,
    "issued_by_user_id" UUID,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "consumed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "devices" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "device_code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "device_type" "device_type" NOT NULL,
    "os_platform" TEXT NOT NULL,
    "status" "device_status" NOT NULL DEFAULT 'ACTIVE',
    "is_virtual_online" BOOLEAN NOT NULL DEFAULT false,
    "last_heartbeat_at" TIMESTAMPTZ(6),
    "last_auth_sync_at" TIMESTAMPTZ(6),
    "last_menu_version_synced" INTEGER,
    "persistent_storage_granted" BOOLEAN,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "printers" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "printer_role" "printer_role" NOT NULL,
    "transport" "printer_transport" NOT NULL,
    "connection_target" TEXT,
    "paper_width_mm" SMALLINT NOT NULL DEFAULT 80,
    "model_name" TEXT,
    "support_status" "printer_support_status" NOT NULL DEFAULT 'UNTESTED_FALLBACK',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "printers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "menu_versions" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL,
    "is_published" BOOLEAN NOT NULL DEFAULT false,
    "snapshot_json" JSONB NOT NULL,
    "published_by_user_id" UUID,
    "published_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "menu_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "menu_categories" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "menu_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "menu_items" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "base_price_paise" INTEGER NOT NULL,
    "gst_rate_bps" INTEGER,
    "hsn_sac_code" TEXT,
    "prep_time_min" INTEGER NOT NULL DEFAULT 5,
    "is_available" BOOLEAN NOT NULL DEFAULT true,
    "available_from" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "is_veg" BOOLEAN,
    "is_archived" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "menu_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "modifier_groups" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "min_select" INTEGER NOT NULL DEFAULT 0,
    "max_select" INTEGER NOT NULL DEFAULT 1,
    "is_archived" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "modifier_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "modifier_options" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "price_delta_paise" INTEGER NOT NULL DEFAULT 0,
    "is_available" BOOLEAN NOT NULL DEFAULT true,
    "is_archived" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "modifier_options_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "menu_item_modifier_groups" (
    "cafe_id" UUID NOT NULL,
    "menu_item_id" UUID NOT NULL,
    "modifier_group_id" UUID NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "menu_item_modifier_groups_pkey" PRIMARY KEY ("cafe_id","menu_item_id","modifier_group_id")
);

-- CreateTable
CREATE TABLE "menu_availability_logs" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "menu_item_id" UUID NOT NULL,
    "is_available" BOOLEAN NOT NULL,
    "changed_by_user_id" UUID,
    "changed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "menu_availability_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cafe_tables" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "table_label" TEXT NOT NULL,
    "qr_token_hash" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "cafe_tables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "table_sessions" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "table_id" UUID NOT NULL,
    "opened_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_activity_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payment_status" "payment_status" NOT NULL DEFAULT 'UNPAID',
    "discount_type" "discount_type",
    "discount_value" INTEGER,
    "discount_paise" INTEGER NOT NULL DEFAULT 0,
    "discount_reason" TEXT,
    "discount_applied_by_user_id" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "closed_reason" "table_session_close_reason",

    CONSTRAINT "table_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customers" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "phone_normalized" TEXT,
    "display_name" TEXT,
    "phone_verification_status" "phone_verification_status" NOT NULL,
    "first_verified_at" TIMESTAMPTZ(6),
    "first_completed_visit_at" TIMESTAMPTZ(6),
    "erased_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_sessions" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_otp_challenges" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "phone_normalized" TEXT NOT NULL,
    "otp_hash" TEXT NOT NULL,
    "attempts" SMALLINT NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "consumed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_otp_challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consent_logs" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "purpose" "consent_purpose" NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "notice_version" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consent_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "data_erasure_requests" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "status" "erasure_status" NOT NULL DEFAULT 'REQUESTED',
    "verified_via" TEXT,
    "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "handled_by_user_id" UUID,
    "notes" TEXT,

    CONSTRAINT "data_erasure_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "order_number" TEXT NOT NULL,
    "channel" "order_channel" NOT NULL,
    "order_status" "order_status" NOT NULL,
    "payment_status" "payment_status" NOT NULL DEFAULT 'UNPAID',
    "customer_id" UUID,
    "table_id" UUID,
    "table_session_id" UUID,
    "origin_device_id" UUID,
    "ack_device_id" UUID,
    "menu_version_id" UUID,
    "client_menu_version_number" INTEGER,
    "idempotency_key" UUID NOT NULL,
    "tracking_token_hash" TEXT,
    "receipt_qr_token_hash" TEXT,
    "subtotal_paise" INTEGER NOT NULL,
    "discount_type" "discount_type",
    "discount_value" INTEGER,
    "discount_paise" INTEGER NOT NULL DEFAULT 0,
    "discount_reason" TEXT,
    "discount_applied_by_user_id" UUID,
    "delivery_fee_paise" INTEGER NOT NULL DEFAULT 0,
    "tax_total_paise" INTEGER NOT NULL DEFAULT 0,
    "total_paise" INTEGER NOT NULL,
    "tax_pricing_mode_snapshot" "tax_pricing_mode" NOT NULL,
    "is_suspicious_flagged" BOOLEAN NOT NULL DEFAULT false,
    "is_first_time_order" BOOLEAN NOT NULL DEFAULT false,
    "created_offline" BOOLEAN NOT NULL DEFAULT false,
    "created_by_user_id" UUID,
    "created_by_revoked_staff" BOOLEAN NOT NULL DEFAULT false,
    "delivery_address" TEXT,
    "delivery_landmark" TEXT,
    "customer_note" TEXT,
    "cancel_reject_reason" "cancel_reject_reason",
    "cancel_reject_note" TEXT,
    "ack_deadline_at" TIMESTAMPTZ(6),
    "device_acknowledged_at" TIMESTAMPTZ(6),
    "confirmed_at" TIMESTAMPTZ(6),
    "promised_ready_at" TIMESTAMPTZ(6),
    "preparing_started_at" TIMESTAMPTZ(6),
    "ready_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_items" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "menu_item_id" UUID,
    "item_name_snapshot" TEXT NOT NULL,
    "unit_price_paise_snapshot" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "modifiers_total_paise" INTEGER NOT NULL DEFAULT 0,
    "line_discount_paise" INTEGER NOT NULL DEFAULT 0,
    "tax_rate_bps_snapshot" INTEGER NOT NULL,
    "cgst_paise_snapshot" INTEGER NOT NULL DEFAULT 0,
    "sgst_paise_snapshot" INTEGER NOT NULL DEFAULT 0,
    "hsn_sac_snapshot" TEXT,
    "line_total_paise" INTEGER NOT NULL,
    "prep_time_min_snapshot" INTEGER NOT NULL,
    "item_note" TEXT,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_item_modifiers" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "modifier_option_id" UUID,
    "group_name_snapshot" TEXT NOT NULL,
    "option_name_snapshot" TEXT NOT NULL,
    "price_delta_paise_snapshot" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "order_item_modifiers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pre_arrival_details" (
    "order_id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "arrival_window_start" TIMESTAMPTZ(6) NOT NULL,
    "arrival_window_end" TIMESTAMPTZ(6) NOT NULL,
    "scheduled_prep_at" TIMESTAMPTZ(6) NOT NULL,
    "live_location_opted_in" BOOLEAN NOT NULL DEFAULT false,
    "is_approaching" BOOLEAN NOT NULL DEFAULT false,
    "approx_distance_meters" INTEGER,
    "last_location_ping_at" TIMESTAMPTZ(6),
    "customer_arrived_at" TIMESTAMPTZ(6),

    CONSTRAINT "pre_arrival_details_pkey" PRIMARY KEY ("order_id")
);

-- CreateTable
CREATE TABLE "order_status_events" (
    "id" BIGSERIAL NOT NULL,
    "cafe_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "from_status" "order_status",
    "to_status" "order_status" NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_user_id" UUID,
    "device_id" UUID,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_status_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_series" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "financial_year" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "last_sequence_number" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "invoice_series_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "order_id" UUID,
    "table_session_id" UUID,
    "invoice_series_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "gstin" TEXT,
    "financial_year" TEXT NOT NULL,
    "sequence_number" INTEGER NOT NULL,
    "invoice_number" TEXT NOT NULL,
    "taxable_amount_paise" INTEGER NOT NULL,
    "discount_paise" INTEGER NOT NULL DEFAULT 0,
    "cgst_paise" INTEGER NOT NULL DEFAULT 0,
    "sgst_paise" INTEGER NOT NULL DEFAULT 0,
    "total_paise" INTEGER NOT NULL,
    "issued_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "order_id" UUID,
    "table_session_id" UUID,
    "method" "payment_method" NOT NULL,
    "status" "payment_status" NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "upi_reference" TEXT,
    "verified_by_user_id" UUID,
    "verified_at" TIMESTAMPTZ(6),
    "waived_by_user_id" UUID,
    "waived_reason" TEXT,
    "waived_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "method" "payment_method" NOT NULL,
    "reference" TEXT,
    "reason" TEXT NOT NULL,
    "refunded_by_user_id" UUID NOT NULL,
    "refunded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "offline_sync_batches" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "batch_idempotency_key" UUID NOT NULL,
    "bills_received" INTEGER NOT NULL DEFAULT 0,
    "bills_deduped" INTEGER NOT NULL DEFAULT 0,
    "bills_flagged" INTEGER NOT NULL DEFAULT 0,
    "status" "sync_batch_status" NOT NULL,
    "uploaded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "offline_sync_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_mismatch_flags" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "sync_batch_id" UUID NOT NULL,
    "client_menu_version_id" UUID,
    "client_menu_version_number" INTEGER,
    "server_menu_version_id" UUID NOT NULL,
    "mismatch_reason" "mismatch_reason" NOT NULL,
    "billed_total_paise" INTEGER NOT NULL,
    "expected_total_paise" INTEGER NOT NULL,
    "diff_details_json" JSONB NOT NULL,
    "acknowledged_by_user_id" UUID,
    "acknowledged_note" TEXT,
    "acknowledged_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "price_mismatch_flags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "day_end_closings" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "status" "day_end_status" NOT NULL DEFAULT 'OPEN',
    "expected_cash_paise" INTEGER NOT NULL DEFAULT 0,
    "counted_cash_paise" INTEGER,
    "cash_variance_paise" INTEGER,
    "expected_upi_paise" INTEGER NOT NULL DEFAULT 0,
    "total_sales_paise" BIGINT NOT NULL DEFAULT 0,
    "total_tax_paise" BIGINT NOT NULL DEFAULT 0,
    "total_refunds_paise" INTEGER NOT NULL DEFAULT 0,
    "total_waived_paise" INTEGER NOT NULL DEFAULT 0,
    "unsynced_bills_reported_count" INTEGER NOT NULL DEFAULT 0,
    "unacknowledged_mismatch_count" INTEGER NOT NULL DEFAULT 0,
    "unclosed_orders_count" INTEGER NOT NULL DEFAULT 0,
    "unsettled_sessions_count" INTEGER NOT NULL DEFAULT 0,
    "override_reason" TEXT,
    "closed_by_user_id" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "day_end_closings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "feedback" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "order_id" UUID,
    "customer_id" UUID,
    "is_verified_order" BOOLEAN NOT NULL DEFAULT false,
    "rating" "feedback_rating" NOT NULL,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "suggestion_text" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "feedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_outbox" (
    "id" UUID NOT NULL,
    "cafe_id" UUID NOT NULL,
    "channel" "notification_channel" NOT NULL,
    "template_key" TEXT NOT NULL,
    "recipient_phone" TEXT,
    "payload_json" JSONB NOT NULL,
    "status" "notification_status" NOT NULL DEFAULT 'PENDING',
    "attempts" SMALLINT NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "provider_message_id" TEXT,
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(6),

    CONSTRAINT "notification_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" BIGSERIAL NOT NULL,
    "cafe_id" UUID NOT NULL,
    "actor_user_id" UUID,
    "actor_role" TEXT,
    "device_id" UUID,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID,
    "reason" TEXT,
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cafes_slug_key" ON "cafes"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "cafe_operating_hours_cafe_id_day_of_week_key" ON "cafe_operating_hours"("cafe_id", "day_of_week");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_normalized_key" ON "users"("phone_normalized");

-- CreateIndex
CREATE UNIQUE INDEX "cafe_memberships_cafe_id_id_key" ON "cafe_memberships"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "cafe_memberships_cafe_id_user_id_key" ON "cafe_memberships"("cafe_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "staff_sessions_token_hash_key" ON "staff_sessions"("token_hash");

-- CreateIndex
CREATE UNIQUE INDEX "password_reset_tokens_token_hash_key" ON "password_reset_tokens"("token_hash");

-- CreateIndex
CREATE UNIQUE INDEX "devices_cafe_id_id_key" ON "devices"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "devices_cafe_id_device_code_key" ON "devices"("cafe_id", "device_code");

-- CreateIndex
CREATE UNIQUE INDEX "printers_cafe_id_id_key" ON "printers"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "menu_versions_cafe_id_id_key" ON "menu_versions"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "menu_versions_cafe_id_version_number_key" ON "menu_versions"("cafe_id", "version_number");

-- CreateIndex
CREATE UNIQUE INDEX "menu_categories_cafe_id_id_key" ON "menu_categories"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "menu_items_cafe_id_id_key" ON "menu_items"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "modifier_groups_cafe_id_id_key" ON "modifier_groups"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "modifier_options_cafe_id_id_key" ON "modifier_options"("cafe_id", "id");

-- CreateIndex
CREATE INDEX "menu_availability_logs_cafe_id_menu_item_id_changed_at_idx" ON "menu_availability_logs"("cafe_id", "menu_item_id", "changed_at");

-- CreateIndex
CREATE UNIQUE INDEX "cafe_tables_qr_token_hash_key" ON "cafe_tables"("qr_token_hash");

-- CreateIndex
CREATE UNIQUE INDEX "cafe_tables_cafe_id_id_key" ON "cafe_tables"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "cafe_tables_cafe_id_table_label_key" ON "cafe_tables"("cafe_id", "table_label");

-- CreateIndex
CREATE UNIQUE INDEX "table_sessions_cafe_id_id_key" ON "table_sessions"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "customers_cafe_id_id_key" ON "customers"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "customer_sessions_token_hash_key" ON "customer_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "whatsapp_otp_challenges_cafe_id_phone_normalized_created_at_idx" ON "whatsapp_otp_challenges"("cafe_id", "phone_normalized", "created_at");

-- CreateIndex
CREATE INDEX "consent_logs_cafe_id_customer_id_purpose_recorded_at_idx" ON "consent_logs"("cafe_id", "customer_id", "purpose", "recorded_at");

-- CreateIndex
CREATE UNIQUE INDEX "orders_tracking_token_hash_key" ON "orders"("tracking_token_hash");

-- CreateIndex
CREATE UNIQUE INDEX "orders_receipt_qr_token_hash_key" ON "orders"("receipt_qr_token_hash");

-- CreateIndex
CREATE INDEX "orders_cafe_id_order_status_created_at_idx" ON "orders"("cafe_id", "order_status", "created_at");

-- CreateIndex
CREATE INDEX "orders_cafe_id_customer_id_completed_at_idx" ON "orders"("cafe_id", "customer_id", "completed_at");

-- CreateIndex
CREATE UNIQUE INDEX "orders_cafe_id_id_key" ON "orders"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_cafe_id_idempotency_key_key" ON "orders"("cafe_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "orders_cafe_id_business_date_order_number_key" ON "orders"("cafe_id", "business_date", "order_number");

-- CreateIndex
CREATE UNIQUE INDEX "order_items_cafe_id_id_key" ON "order_items"("cafe_id", "id");

-- CreateIndex
CREATE INDEX "pre_arrival_details_scheduled_prep_at_idx" ON "pre_arrival_details"("scheduled_prep_at");

-- CreateIndex
CREATE UNIQUE INDEX "pre_arrival_details_cafe_id_order_id_key" ON "pre_arrival_details"("cafe_id", "order_id");

-- CreateIndex
CREATE INDEX "order_status_events_cafe_id_id_idx" ON "order_status_events"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_series_cafe_id_id_key" ON "invoice_series"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_series_cafe_id_device_id_financial_year_key" ON "invoice_series"("cafe_id", "device_id", "financial_year");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_cafe_id_id_key" ON "invoices"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_cafe_id_device_id_financial_year_sequence_number_key" ON "invoices"("cafe_id", "device_id", "financial_year", "sequence_number");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_cafe_id_invoice_number_key" ON "invoices"("cafe_id", "invoice_number");

-- CreateIndex
CREATE UNIQUE INDEX "payments_cafe_id_id_key" ON "payments"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "offline_sync_batches_cafe_id_id_key" ON "offline_sync_batches"("cafe_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "offline_sync_batches_cafe_id_batch_idempotency_key_key" ON "offline_sync_batches"("cafe_id", "batch_idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "price_mismatch_flags_cafe_id_order_id_key" ON "price_mismatch_flags"("cafe_id", "order_id");

-- CreateIndex
CREATE UNIQUE INDEX "day_end_closings_cafe_id_business_date_key" ON "day_end_closings"("cafe_id", "business_date");

-- CreateIndex
CREATE INDEX "notification_outbox_status_next_attempt_at_idx" ON "notification_outbox"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "audit_logs_cafe_id_created_at_idx" ON "audit_logs"("cafe_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "audit_logs_cafe_id_entity_type_entity_id_idx" ON "audit_logs"("cafe_id", "entity_type", "entity_id");

-- AddForeignKey
ALTER TABLE "cafe_settings" ADD CONSTRAINT "cafe_settings_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cafe_operating_hours" ADD CONSTRAINT "cafe_operating_hours_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cafe_memberships" ADD CONSTRAINT "cafe_memberships_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cafe_memberships" ADD CONSTRAINT "cafe_memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_sessions" ADD CONSTRAINT "staff_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_sessions" ADD CONSTRAINT "staff_sessions_active_cafe_id_fkey" FOREIGN KEY ("active_cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_sessions" ADD CONSTRAINT "staff_sessions_active_cafe_id_device_id_fkey" FOREIGN KEY ("active_cafe_id", "device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_issued_by_user_id_fkey" FOREIGN KEY ("issued_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devices" ADD CONSTRAINT "devices_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "printers" ADD CONSTRAINT "printers_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "printers" ADD CONSTRAINT "printers_cafe_id_device_id_fkey" FOREIGN KEY ("cafe_id", "device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_versions" ADD CONSTRAINT "menu_versions_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_versions" ADD CONSTRAINT "menu_versions_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_categories" ADD CONSTRAINT "menu_categories_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_cafe_id_category_id_fkey" FOREIGN KEY ("cafe_id", "category_id") REFERENCES "menu_categories"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "modifier_groups" ADD CONSTRAINT "modifier_groups_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "modifier_options" ADD CONSTRAINT "modifier_options_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "modifier_options" ADD CONSTRAINT "modifier_options_cafe_id_group_id_fkey" FOREIGN KEY ("cafe_id", "group_id") REFERENCES "modifier_groups"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_item_modifier_groups" ADD CONSTRAINT "menu_item_modifier_groups_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_item_modifier_groups" ADD CONSTRAINT "menu_item_modifier_groups_cafe_id_menu_item_id_fkey" FOREIGN KEY ("cafe_id", "menu_item_id") REFERENCES "menu_items"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_item_modifier_groups" ADD CONSTRAINT "menu_item_modifier_groups_cafe_id_modifier_group_id_fkey" FOREIGN KEY ("cafe_id", "modifier_group_id") REFERENCES "modifier_groups"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_availability_logs" ADD CONSTRAINT "menu_availability_logs_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_availability_logs" ADD CONSTRAINT "menu_availability_logs_cafe_id_menu_item_id_fkey" FOREIGN KEY ("cafe_id", "menu_item_id") REFERENCES "menu_items"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "menu_availability_logs" ADD CONSTRAINT "menu_availability_logs_changed_by_user_id_fkey" FOREIGN KEY ("changed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cafe_tables" ADD CONSTRAINT "cafe_tables_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "table_sessions" ADD CONSTRAINT "table_sessions_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "table_sessions" ADD CONSTRAINT "table_sessions_cafe_id_table_id_fkey" FOREIGN KEY ("cafe_id", "table_id") REFERENCES "cafe_tables"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "table_sessions" ADD CONSTRAINT "table_sessions_discount_applied_by_user_id_fkey" FOREIGN KEY ("discount_applied_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customers" ADD CONSTRAINT "customers_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_sessions" ADD CONSTRAINT "customer_sessions_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_sessions" ADD CONSTRAINT "customer_sessions_cafe_id_customer_id_fkey" FOREIGN KEY ("cafe_id", "customer_id") REFERENCES "customers"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_otp_challenges" ADD CONSTRAINT "whatsapp_otp_challenges_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consent_logs" ADD CONSTRAINT "consent_logs_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consent_logs" ADD CONSTRAINT "consent_logs_cafe_id_customer_id_fkey" FOREIGN KEY ("cafe_id", "customer_id") REFERENCES "customers"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data_erasure_requests" ADD CONSTRAINT "data_erasure_requests_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data_erasure_requests" ADD CONSTRAINT "data_erasure_requests_cafe_id_customer_id_fkey" FOREIGN KEY ("cafe_id", "customer_id") REFERENCES "customers"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data_erasure_requests" ADD CONSTRAINT "data_erasure_requests_handled_by_user_id_fkey" FOREIGN KEY ("handled_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cafe_id_customer_id_fkey" FOREIGN KEY ("cafe_id", "customer_id") REFERENCES "customers"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cafe_id_table_id_fkey" FOREIGN KEY ("cafe_id", "table_id") REFERENCES "cafe_tables"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cafe_id_table_session_id_fkey" FOREIGN KEY ("cafe_id", "table_session_id") REFERENCES "table_sessions"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cafe_id_origin_device_id_fkey" FOREIGN KEY ("cafe_id", "origin_device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cafe_id_ack_device_id_fkey" FOREIGN KEY ("cafe_id", "ack_device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cafe_id_menu_version_id_fkey" FOREIGN KEY ("cafe_id", "menu_version_id") REFERENCES "menu_versions"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_discount_applied_by_user_id_fkey" FOREIGN KEY ("discount_applied_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_cafe_id_order_id_fkey" FOREIGN KEY ("cafe_id", "order_id") REFERENCES "orders"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_cafe_id_menu_item_id_fkey" FOREIGN KEY ("cafe_id", "menu_item_id") REFERENCES "menu_items"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_item_modifiers" ADD CONSTRAINT "order_item_modifiers_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_item_modifiers" ADD CONSTRAINT "order_item_modifiers_cafe_id_order_item_id_fkey" FOREIGN KEY ("cafe_id", "order_item_id") REFERENCES "order_items"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_item_modifiers" ADD CONSTRAINT "order_item_modifiers_cafe_id_modifier_option_id_fkey" FOREIGN KEY ("cafe_id", "modifier_option_id") REFERENCES "modifier_options"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pre_arrival_details" ADD CONSTRAINT "pre_arrival_details_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pre_arrival_details" ADD CONSTRAINT "pre_arrival_details_cafe_id_order_id_fkey" FOREIGN KEY ("cafe_id", "order_id") REFERENCES "orders"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_status_events" ADD CONSTRAINT "order_status_events_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_status_events" ADD CONSTRAINT "order_status_events_cafe_id_order_id_fkey" FOREIGN KEY ("cafe_id", "order_id") REFERENCES "orders"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_status_events" ADD CONSTRAINT "order_status_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_status_events" ADD CONSTRAINT "order_status_events_cafe_id_device_id_fkey" FOREIGN KEY ("cafe_id", "device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_series" ADD CONSTRAINT "invoice_series_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_series" ADD CONSTRAINT "invoice_series_cafe_id_device_id_fkey" FOREIGN KEY ("cafe_id", "device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_cafe_id_order_id_fkey" FOREIGN KEY ("cafe_id", "order_id") REFERENCES "orders"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_cafe_id_table_session_id_fkey" FOREIGN KEY ("cafe_id", "table_session_id") REFERENCES "table_sessions"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_cafe_id_invoice_series_id_fkey" FOREIGN KEY ("cafe_id", "invoice_series_id") REFERENCES "invoice_series"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_cafe_id_device_id_fkey" FOREIGN KEY ("cafe_id", "device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_cafe_id_order_id_fkey" FOREIGN KEY ("cafe_id", "order_id") REFERENCES "orders"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_cafe_id_table_session_id_fkey" FOREIGN KEY ("cafe_id", "table_session_id") REFERENCES "table_sessions"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_verified_by_user_id_fkey" FOREIGN KEY ("verified_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_waived_by_user_id_fkey" FOREIGN KEY ("waived_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_cafe_id_payment_id_fkey" FOREIGN KEY ("cafe_id", "payment_id") REFERENCES "payments"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_refunded_by_user_id_fkey" FOREIGN KEY ("refunded_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "offline_sync_batches" ADD CONSTRAINT "offline_sync_batches_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "offline_sync_batches" ADD CONSTRAINT "offline_sync_batches_cafe_id_device_id_fkey" FOREIGN KEY ("cafe_id", "device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_mismatch_flags" ADD CONSTRAINT "price_mismatch_flags_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_mismatch_flags" ADD CONSTRAINT "price_mismatch_flags_cafe_id_order_id_fkey" FOREIGN KEY ("cafe_id", "order_id") REFERENCES "orders"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_mismatch_flags" ADD CONSTRAINT "price_mismatch_flags_cafe_id_sync_batch_id_fkey" FOREIGN KEY ("cafe_id", "sync_batch_id") REFERENCES "offline_sync_batches"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_mismatch_flags" ADD CONSTRAINT "price_mismatch_flags_cafe_id_client_menu_version_id_fkey" FOREIGN KEY ("cafe_id", "client_menu_version_id") REFERENCES "menu_versions"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_mismatch_flags" ADD CONSTRAINT "price_mismatch_flags_cafe_id_server_menu_version_id_fkey" FOREIGN KEY ("cafe_id", "server_menu_version_id") REFERENCES "menu_versions"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_mismatch_flags" ADD CONSTRAINT "price_mismatch_flags_acknowledged_by_user_id_fkey" FOREIGN KEY ("acknowledged_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "day_end_closings" ADD CONSTRAINT "day_end_closings_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "day_end_closings" ADD CONSTRAINT "day_end_closings_closed_by_user_id_fkey" FOREIGN KEY ("closed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_cafe_id_order_id_fkey" FOREIGN KEY ("cafe_id", "order_id") REFERENCES "orders"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_cafe_id_customer_id_fkey" FOREIGN KEY ("cafe_id", "customer_id") REFERENCES "customers"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_cafe_id_fkey" FOREIGN KEY ("cafe_id") REFERENCES "cafes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_cafe_id_device_id_fkey" FOREIGN KEY ("cafe_id", "device_id") REFERENCES "devices"("cafe_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ===========================================================================
-- Custom PostgreSQL CHECK constraints, partial unique indexes & partial indexes
-- (Cannot be expressed in Prisma schema DSL directly)
-- ===========================================================================

-- cafes
ALTER TABLE "cafes"
  ADD CONSTRAINT "cafes_invoice_cafe_code_chk" CHECK ("invoice_cafe_code" ~ '^[A-Z0-9]{2}$');

CREATE UNIQUE INDEX "cafes_gstin_invoice_cafe_code_key"
  ON "cafes"("gstin", "invoice_cafe_code")
  WHERE "gstin" IS NOT NULL;

-- cafe_settings
ALTER TABLE "cafe_settings"
  ADD CONSTRAINT "cafe_settings_delivery_fee_chk" CHECK ("delivery_fee_paise" >= 0),
  ADD CONSTRAINT "cafe_settings_gst_bps_chk" CHECK ("default_gst_bps" >= 0 AND "default_gst_bps" <= 2800),
  ADD CONSTRAINT "cafe_settings_heartbeat_timeout_chk" CHECK ("offline_heartbeat_timeout_sec" >= 20),
  ADD CONSTRAINT "cafe_settings_ack_timeout_chk" CHECK ("device_ack_timeout_sec" >= 15),
  ADD CONSTRAINT "cafe_settings_delivery_timeout_chk" CHECK ("delivery_accept_timeout_sec" >= 60),
  ADD CONSTRAINT "cafe_settings_prep_buffer_chk" CHECK ("prearrival_prep_buffer_min" >= 0),
  ADD CONSTRAINT "cafe_settings_noshow_grace_chk" CHECK ("noshow_grace_min" >= 5),
  ADD CONSTRAINT "cafe_settings_session_settled_close_chk" CHECK ("table_session_settled_close_min" >= 1),
  ADD CONSTRAINT "cafe_settings_session_idle_close_chk" CHECK ("table_session_idle_close_min" >= 30),
  ADD CONSTRAINT "cafe_settings_suspicious_limit_chk" CHECK ("suspicious_unpaid_order_limit" >= 1),
  ADD CONSTRAINT "cafe_settings_suspicious_value_chk" CHECK ("suspicious_order_value_paise" >= 0),
  ADD CONSTRAINT "cafe_settings_regular_threshold_chk" CHECK ("regular_visit_threshold_30d" >= 2),
  ADD CONSTRAINT "cafe_settings_visit_window_chk" CHECK ("visit_grouping_window_min" >= 15),
  ADD CONSTRAINT "cafe_settings_receipt_qr_hours_chk" CHECK ("receipt_qr_valid_hours" >= 1),
  ADD CONSTRAINT "cafe_settings_offline_pin_window_chk" CHECK ("offline_pin_window_hours" >= 1 AND "offline_pin_window_hours" <= 168),
  ADD CONSTRAINT "cafe_settings_offline_idle_lock_chk" CHECK ("offline_idle_lock_min" >= 1),
  ADD CONSTRAINT "cafe_settings_counter_phone_warn_chk" CHECK ("counter_phone_warn_per_day" >= 2),
  ADD CONSTRAINT "cafe_settings_staff_discount_bps_chk" CHECK ("max_staff_discount_bps" >= 0 AND "max_staff_discount_bps" <= 10000),
  ADD CONSTRAINT "cafe_settings_mgr_discount_bps_chk" CHECK ("max_manager_discount_bps" >= 0 AND "max_manager_discount_bps" <= 10000),
  ADD CONSTRAINT "cafe_settings_mgr_discount_paise_chk" CHECK ("max_manager_discount_paise" >= 0);

-- cafe_operating_hours
ALTER TABLE "cafe_operating_hours"
  ADD CONSTRAINT "cafe_operating_hours_dow_chk" CHECK ("day_of_week" >= 0 AND "day_of_week" <= 6);

-- users
ALTER TABLE "users"
  ADD CONSTRAINT "users_contact_chk" CHECK ("email" IS NOT NULL OR "phone_normalized" IS NOT NULL);

-- devices
ALTER TABLE "devices"
  ADD CONSTRAINT "devices_device_code_chk" CHECK ("device_code" ~ '^[A-Z0-9]{2}$');

-- printers
ALTER TABLE "printers"
  ADD CONSTRAINT "printers_paper_width_chk" CHECK ("paper_width_mm" IN (58, 80));

-- menu_items
ALTER TABLE "menu_items"
  ADD CONSTRAINT "menu_items_base_price_chk" CHECK ("base_price_paise" >= 0),
  ADD CONSTRAINT "menu_items_gst_bps_chk" CHECK ("gst_rate_bps" IS NULL OR ("gst_rate_bps" >= 0 AND "gst_rate_bps" <= 2800)),
  ADD CONSTRAINT "menu_items_prep_time_chk" CHECK ("prep_time_min" >= 1);

-- modifier_groups & modifier_options
ALTER TABLE "modifier_groups"
  ADD CONSTRAINT "modifier_groups_select_chk" CHECK ("min_select" >= 0 AND "max_select" >= "min_select");

ALTER TABLE "modifier_options"
  ADD CONSTRAINT "modifier_options_price_delta_chk" CHECK ("price_delta_paise" >= 0);

-- table_sessions (at most 1 active session per table; discount reason required)
ALTER TABLE "table_sessions"
  ADD CONSTRAINT "table_sessions_discount_chk" CHECK ("discount_paise" >= 0 AND ("discount_paise" = 0 OR ("discount_reason" IS NOT NULL AND length(trim("discount_reason")) > 0)));

CREATE UNIQUE INDEX "table_sessions_one_active_per_table_key"
  ON "table_sessions"("cafe_id", "table_id")
  WHERE "closed_at" IS NULL;

-- customers (phone unique per cafe when not erased)
CREATE UNIQUE INDEX "customers_cafe_phone_key"
  ON "customers"("cafe_id", "phone_normalized")
  WHERE "phone_normalized" IS NOT NULL;

-- whatsapp_otp_challenges
ALTER TABLE "whatsapp_otp_challenges"
  ADD CONSTRAINT "whatsapp_otp_attempts_chk" CHECK ("attempts" >= 0 AND "attempts" <= 5);

-- orders
ALTER TABLE "orders"
  ADD CONSTRAINT "orders_money_nonneg_chk" CHECK (
    "subtotal_paise" >= 0 AND
    "discount_paise" >= 0 AND
    "discount_paise" <= "subtotal_paise" AND
    "delivery_fee_paise" >= 0 AND
    "tax_total_paise" >= 0 AND
    "total_paise" >= 0
  ),
  ADD CONSTRAINT "orders_discount_reason_chk" CHECK (
    "discount_paise" = 0 OR ("discount_reason" IS NOT NULL AND length(trim("discount_reason")) > 0)
  ),
  ADD CONSTRAINT "orders_text_len_chk" CHECK (
    ("delivery_address" IS NULL OR length("delivery_address") <= 500) AND
    ("delivery_landmark" IS NULL OR length("delivery_landmark") <= 200) AND
    ("customer_note" IS NULL OR length("customer_note") <= 300) AND
    ("cancel_reject_note" IS NULL OR length("cancel_reject_note") <= 300)
  );

CREATE INDEX "orders_pending_ack_deadline_idx"
  ON "orders"("ack_deadline_at")
  WHERE "order_status" = 'PENDING_ACK';

CREATE INDEX "orders_blocking_unpaid_idx"
  ON "orders"("cafe_id", "customer_id")
  WHERE "payment_status" IN ('UNPAID', 'PARTIALLY_PAID', 'FAILED');

-- order_items & order_item_modifiers
ALTER TABLE "order_items"
  ADD CONSTRAINT "order_items_values_chk" CHECK (
    "unit_price_paise_snapshot" >= 0 AND
    "quantity" >= 1 AND
    "modifiers_total_paise" >= 0 AND
    "line_discount_paise" >= 0 AND
    "tax_rate_bps_snapshot" >= 0 AND "tax_rate_bps_snapshot" <= 2800 AND
    "cgst_paise_snapshot" >= 0 AND
    "sgst_paise_snapshot" >= 0 AND
    "line_total_paise" >= 0 AND
    "prep_time_min_snapshot" >= 1
  );

ALTER TABLE "order_item_modifiers"
  ADD CONSTRAINT "order_item_modifiers_price_chk" CHECK ("price_delta_paise_snapshot" >= 0);

-- pre_arrival_details (strict 5-minute window)
ALTER TABLE "pre_arrival_details"
  ADD CONSTRAINT "pre_arrival_window_5min_chk" CHECK ("arrival_window_end" = "arrival_window_start" + interval '5 minutes'),
  ADD CONSTRAINT "pre_arrival_distance_chk" CHECK ("approx_distance_meters" IS NULL OR "approx_distance_meters" >= 0);

-- invoice_series
ALTER TABLE "invoice_series"
  ADD CONSTRAINT "invoice_series_fy_chk" CHECK ("financial_year" ~ '^[0-9]{4}$'),
  ADD CONSTRAINT "invoice_series_prefix_chk" CHECK ("prefix" ~ '^[A-Z0-9]{4}/[0-9]{4}$'),
  ADD CONSTRAINT "invoice_series_seq_chk" CHECK ("last_sequence_number" >= 0 AND "last_sequence_number" <= 999999);

-- invoices (<= 16 chars, exact XOR between order_id and table_session_id, GSTIN uniqueness)
ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_invoice_number_len_chk" CHECK (length("invoice_number") <= 16),
  ADD CONSTRAINT "invoices_target_xor_chk" CHECK (("order_id" IS NOT NULL) <> ("table_session_id" IS NOT NULL)),
  ADD CONSTRAINT "invoices_fy_chk" CHECK ("financial_year" ~ '^[0-9]{4}$'),
  ADD CONSTRAINT "invoices_seq_chk" CHECK ("sequence_number" >= 1 AND "sequence_number" <= 999999),
  ADD CONSTRAINT "invoices_money_chk" CHECK (
    "taxable_amount_paise" >= 0 AND
    "discount_paise" >= 0 AND
    "cgst_paise" >= 0 AND
    "sgst_paise" >= 0 AND
    "total_paise" >= 0
  );

CREATE UNIQUE INDEX "invoices_cafe_order_key"
  ON "invoices"("cafe_id", "order_id")
  WHERE "order_id" IS NOT NULL;

CREATE UNIQUE INDEX "invoices_cafe_table_session_key"
  ON "invoices"("cafe_id", "table_session_id")
  WHERE "table_session_id" IS NOT NULL;

CREATE UNIQUE INDEX "invoices_gstin_invoice_number_key"
  ON "invoices"("gstin", "invoice_number")
  WHERE "gstin" IS NOT NULL;

-- payments (exact XOR between order_id and table_session_id, waived reason mandatory)
ALTER TABLE "payments"
  ADD CONSTRAINT "payments_target_xor_chk" CHECK (("order_id" IS NOT NULL) <> ("table_session_id" IS NOT NULL)),
  ADD CONSTRAINT "payments_amount_chk" CHECK ("amount_paise" >= 0),
  ADD CONSTRAINT "payments_waived_reason_chk" CHECK (
    "status" <> 'WAIVED' OR ("waived_reason" IS NOT NULL AND length(trim("waived_reason")) > 0)
  );

-- refunds
ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_amount_chk" CHECK ("amount_paise" > 0);

-- day_end_closings
ALTER TABLE "day_end_closings"
  ADD CONSTRAINT "day_end_closings_counts_chk" CHECK (
    "unsynced_bills_reported_count" >= 0 AND
    "unacknowledged_mismatch_count" >= 0 AND
    "unclosed_orders_count" >= 0 AND
    "unsettled_sessions_count" >= 0
  );

-- feedback (1 feedback per order when linked)
ALTER TABLE "feedback"
  ADD CONSTRAINT "feedback_suggestion_len_chk" CHECK ("suggestion_text" IS NULL OR length("suggestion_text") <= 200);

CREATE UNIQUE INDEX "feedback_cafe_order_key"
  ON "feedback"("cafe_id", "order_id")
  WHERE "order_id" IS NOT NULL;
