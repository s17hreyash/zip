# .ZIP — Database Schema (Stage 1 Only)

> **Status:** Stage 1 schema design (**documentation only — no Prisma files, SQL migrations, or code yet**).
> **Engine:** PostgreSQL 16+ (managed instance recommended; see [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md) §10).
> **Scope:** Stage 1 core foundation & trial only. Deferred Stage 2–4 tables (inventory, recipes, POs, suppliers, central kitchen, loyalty/wallet, reservations, aggregator reconciliation, payroll, tasks) are intentionally excluded so the schema stays lean.
> **Product rule:** `.ZIP` serves **any independent cafe** — One Bite is only the demo/first trial site. All hardware, tax, payment, hours, invoice format, and threshold settings are per-cafe or per-device rows.

---

## 1. Global Design Conventions

1. **Money in integer paise:** Every monetary column is suffixed `_paise` and typed **`INTEGER`** (range up to ₹21,474,836.47 per single order/line — use `BIGINT` for any future multi-month aggregate/materialized summary tables). **Never use `FLOAT`, `DOUBLE`, or unscaled decimals for money.**
2. **Primary keys:** `UUID` (generated as UUIDv7 in app or `gen_random_uuid()` in DB — UUIDv7 preferred for B-tree index locality).
3. **Timestamps:** All timestamps are **`TIMESTAMPTZ`** stored in **UTC**. Cafe-local displays and Indian Financial Year (`Apr 1 – Mar 31`) calculations convert using `cafes.timezone` (default `'Asia/Kolkata'`).
4. **Hard multi-cafe isolation via composite Foreign Keys:**
   - **Every tenant table** has `cafe_id UUID NOT NULL` referencing `cafes(id)`.
   - Every tenant table referenced by another tenant table declares **`UNIQUE (cafe_id, id)`**.
   - Every tenant-to-tenant foreign key is **`FOREIGN KEY (cafe_id, ref_id) REFERENCES target(cafe_id, id)`**.
   - Result: PostgreSQL **physically refuses** to link an order in Cafe A to a menu item, table, customer, device, or payment in Cafe B.
5. **No hard deletes on financial/audit records:** Orders, invoices, payments, refunds, audit logs, and consent logs are never hard-deleted. Customer **erasure** scrubs/anonymizes PII columns in place while preserving financial totals (Section 8).
6. **Sale-time snapshots:** `order_items` and `order_item_modifiers` snapshot item/modifier **names, unit prices, tax rates, and tax amounts at time of sale** so later menu edits never alter historical bills or GST totals.
7. **Text safety:** Customer-entered free text (`notes`, `comment`, `suggestion_text`, `delivery_address`) is stored raw (length-capped via `CHECK`), validated with Zod, and **escaped on output/display** (BR-12).

---

## 2. PostgreSQL Enums

| Enum Name | Allowed Values |
|---|---|
| `staff_role` | `OWNER`, `MANAGER`, `BARISTA_STAFF` |
| `cafe_online_status` | `ONLINE`, `OFFLINE` |
| `device_type` | `POS_COUNTER`, `KITCHEN_DISPLAY`, `SHARED_POS_KITCHEN` |
| `device_status` | `ACTIVE`, `REVOKED` |
| `printer_transport` | `LAN_TCP`, `USB`, `BLUETOOTH`, `BROWSER_FALLBACK` |
| `printer_role` | `RECEIPT`, `KOT`, `BOTH` |
| `printer_support_status` | `CERTIFIED`, `UNTESTED_FALLBACK` |
| `tax_pricing_mode` | `INCLUSIVE`, `EXCLUSIVE` |
| `order_channel` | `COUNTER`, `TAKEAWAY`, `TABLE_QR`, `PRE_ARRIVAL`, `DELIVERY` |
| `order_status` | `PENDING_ACK`, `EXPIRED`, `PENDING_ACCEPTANCE`, `NOT_YET`, `PREPARING`, `READY`, `OUT_FOR_DELIVERY`, `COMPLETED`, `CANCELLED`, `REJECTED` *(Note: `QUEUED` does not exist per D-08)* |
| `payment_status` | `UNPAID`, `PENDING_VERIFICATION`, `PARTIALLY_PAID`, `PAID`, `FAILED`, `VOIDED`, `WAIVED`, `REFUND_PENDING`, `REFUNDED` |
| `payment_method` | `CASH`, `UPI` |
| `cancel_reject_reason` | `CUSTOMER_CANCELLED`, `STAFF_REJECTED`, `OUT_OF_STOCK`, `UNPAID_TIMEOUT`, `DELIVERY_UNAVAILABLE`, `CAFE_DEVICE_NO_ACK`, `SPOILAGE`, `OTHER` |
| `phone_verification_status` | `VERIFIED_WHATSAPP`, `UNVERIFIED_COUNTER`, `ANONYMIZED` |
| `consent_purpose` | `TRANSACTIONAL_WHATSAPP`, `MARKETING_OPT_IN`, `FEEDBACK_CONTACT_OPT_IN`, `LIVE_LOCATION_SESSION` |
| `feedback_rating` | `POOR`, `OKAY`, `LOVED` *(or 1–5 integer check — map cleanly in API)* |
| `discount_type` | `FLAT_PAISE`, `PERCENT_BPS` |
| `sync_batch_status` | `PROCESSING`, `COMPLETED`, `COMPLETED_WITH_FLAGS` |
| `mismatch_reason` | `PRICE_DIFF`, `TAX_DIFF`, `STALE_MENU_VERSION`, `UNKNOWN_MENU_VERSION`, `ITEM_NOT_FOUND`, `DISCOUNT_LIMIT_EXCEEDED` |
| `table_session_close_reason` | `ALL_ORDERS_SETTLED`, `IDLE_TIMEOUT`, `STAFF_CLOSED`, `NEW_SESSION_REPLACED` |
| `day_end_status` | `OPEN`, `CLOSED` |
| `notification_channel` | `WHATSAPP`, `WEB_STATUS` |
| `notification_status` | `PENDING`, `SENT`, `FAILED`, `DEAD_LETTER` |
| `erasure_status` | `REQUESTED`, `VERIFIED`, `COMPLETED`, `REJECTED` |

---

## 3. Entity-Relationship Diagram (Stage 1 Core)

```mermaid
erDiagram
    cafes ||--|| cafe_settings : has
    cafes ||--o{ cafe_operating_hours : defines
    cafes ||--o{ cafe_memberships : grants
    users ||--o{ cafe_memberships : holds
    users ||--o{ staff_sessions : opens
    cafes ||--o{ devices : registers
    devices ||--o{ printers : connects
    devices ||--o{ invoice_series : owns
    cafes ||--o{ menu_versions : publishes
    menu_versions ||--o{ menu_categories : contains
    menu_categories ||--o{ menu_items : contains
    cafes ||--o{ modifier_groups : defines
    modifier_groups ||--o{ modifier_options : offers
    menu_items ||--o{ menu_item_modifier_groups : allows
    modifier_groups ||--o{ menu_item_modifier_groups : linked
    cafes ||--o{ cafe_tables : has
    cafe_tables ||--o{ table_sessions : tracks
    cafes ||--o{ customers : serves
    customers ||--o{ customer_sessions : authenticates
    customers ||--o{ consent_logs : grants
    customers ||--o{ data_erasure_requests : submits
    cafes ||--o{ orders : receives
    customers o|--o{ orders : places
    table_sessions o|--o{ orders : groups
    devices o|--o{ orders : originates_or_acks
    menu_versions ||--o{ orders : priced_with
    orders ||--|{ order_items : contains
    order_items ||--o{ order_item_modifiers : customizes
    orders ||--o| pre_arrival_details : schedules
    orders ||--o{ order_status_events : logs
    orders ||--o| invoices : billed_as
    invoice_series ||--o{ invoices : numbers
    orders ||--o{ payments : records
    payments ||--o{ refunds : refunds
    devices ||--o{ offline_sync_batches : uploads
    orders ||--o| price_mismatch_flags : flags
    orders o|--o| feedback : receives
    cafes ||--o{ day_end_closings : closes
    cafes ||--o{ notification_outbox : queues
    cafes ||--o{ audit_logs : records
```

---

## 4. Table Definitions (Stage 1)

*(Unless noted as **Global**, every table is **Tenant-scoped** and includes `UNIQUE (cafe_id, id)` whenever referenced by another tenant table.)*

### 4.1 Platform, Cafes, Auth, Devices & Printers

#### `cafes` *(Tenant root)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | Tenant ID |
| `slug` | `TEXT` | `NOT NULL UNIQUE` | Public URL slug for mobile web menu |
| `name` | `TEXT` | `NOT NULL` | Display name |
| `invoice_cafe_code` | `TEXT` | `NOT NULL CHECK (invoice_cafe_code ~ '^[A-Z0-9]{2}$')` | **Exact 2-char code (`CAFE2`)** — unique across cafes sharing one `gstin`! |
| `timezone` | `TEXT` | `NOT NULL DEFAULT 'Asia/Kolkata'` | Local time & FY calculations |
| `phone` | `TEXT` | `NULL` | Cafe contact phone |
| `address` | `TEXT` | `NULL` | Cafe street address |
| `latitude` | `DOUBLE PRECISION` | `NULL` | Optional — only for Stage 1 "approaching" distance badge |
| `longitude` | `DOUBLE PRECISION` | `NULL` | Optional |
| `gstin` | `TEXT` | `NULL` | Per-cafe GSTIN if registered (**format check: CA to confirm**) |
| `online_status` | `cafe_online_status` | `NOT NULL DEFAULT 'OFFLINE'` | Automatically flipped `OFFLINE` on heartbeat timeout (BR-19) |
| `last_device_heartbeat_at` | `TIMESTAMPTZ` | `NULL` | Latest active POS/kitchen heartbeat |
| `manual_offline_override` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Staff manual pause of online ordering |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Partial Unique Index:* | — | `UNIQUE (gstin, invoice_cafe_code) WHERE gstin IS NOT NULL` | **Prevents colliding invoice prefixes when multiple cafes share one GSTIN** |

#### `cafe_settings` *(Tenant — 1:1 with `cafes`)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `cafe_id` | `UUID` | `PK, FK -> cafes(id)` | |
| `pay_at_pickup_enabled` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | Per-cafe toggle (D-04 / BR-16) |
| `direct_delivery_enabled` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Per-cafe toggle (D-01) |
| `delivery_fee_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Flat Stage 1 fee if delivery enabled |
| `upi_id` | `TEXT` | `NULL CHECK (length(upi_id) <= 100)` | Per-cafe UPI VPA for QR (`upi://pay?pa=...`); **Owner-only edit + audit log** |
| `upi_payee_name` | `TEXT` | `NULL CHECK (length(upi_payee_name) <= 100)` | Displayed payee name in UPI QR; **Owner-only edit + audit log** |
| `tax_enabled` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | **Enable only after CA confirms `OQ-06`** |
| `tax_pricing_mode` | `tax_pricing_mode` | `NOT NULL DEFAULT 'INCLUSIVE'` | `INCLUSIVE` or `EXCLUSIVE` |
| `default_gst_bps` | `INTEGER` | `NOT NULL DEFAULT 500 CHECK (0 <= x <= 2800)` | Basis points (`500` = 5.00%; placeholder pending CA!) |
| `invoice_number_pattern` | `TEXT` | `NOT NULL DEFAULT '{CAFE2}{DEV2}/{FY4}/{SEQ6}'` | **16 chars exact up to `999999` — CA to confirm!** |
| `offline_heartbeat_timeout_sec` | `INTEGER` | `NOT NULL DEFAULT 60 CHECK (>= 20)` | Pause online ordering threshold |
| `device_ack_timeout_sec` | `INTEGER` | `NOT NULL DEFAULT 60 CHECK (>= 15)` | 60s ACK expiry (D-09) |
| `delivery_accept_timeout_sec` | `INTEGER` | `NOT NULL DEFAULT 600 CHECK (>= 60)` | Default 10 min (OQ-03) |
| `prearrival_prep_buffer_min` | `INTEGER` | `NOT NULL DEFAULT 2 CHECK (>= 0)` | Buffer before `window_start - max_prep` (OQ-11) |
| `noshow_grace_min` | `INTEGER` | `NOT NULL DEFAULT 30 CHECK (>= 5)` | Wait before Manager can cancel `READY` no-show |
| `table_session_settled_close_min` | `INTEGER` | `NOT NULL DEFAULT 15 CHECK (>= 1)` | Auto-close grace after all orders settled |
| `table_session_idle_close_min` | `INTEGER` | `NOT NULL DEFAULT 120 CHECK (>= 30)` | Auto-close idle session timeout |
| `suspicious_unpaid_order_limit` | `INTEGER` | `NOT NULL DEFAULT 3 CHECK (>= 1)` | BR-04 trigger |
| `suspicious_order_value_paise` | `INTEGER` | `NOT NULL DEFAULT 200000 CHECK (>= 0)` | Default ₹2,000 (BR-04) |
| `regular_visit_threshold_30d` | `INTEGER` | `NOT NULL DEFAULT 4 CHECK (>= 2)` | D-11 / BR-20 configurable per cafe |
| `visit_grouping_window_min` | `INTEGER` | `NOT NULL DEFAULT 60 CHECK (>= 15)` | Default 60 min (BR-20) |
| `receipt_qr_valid_hours` | `INTEGER` | `NOT NULL DEFAULT 48 CHECK (>= 1)` | Retroactive link & feedback window |
| `offline_pin_window_hours` | `INTEGER` | `NOT NULL DEFAULT 72 CHECK (1 <= x <= 168)` | Max offline PIN unlock window |
| `offline_idle_lock_min` | `INTEGER` | `NOT NULL DEFAULT 15 CHECK (>= 1)` | Screen idle lock |
| `counter_phone_warn_per_day` | `INTEGER` | `NOT NULL DEFAULT 5 CHECK (>= 2)` | Outlier warning threshold (OQ-08) |
| `max_staff_discount_bps` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (0 <= x <= 10000)` | Barista discount cap (`0` = disabled by default) |
| `max_manager_discount_bps` | `INTEGER` | `NOT NULL DEFAULT 1500 CHECK (0 <= x <= 10000)` | Manager % cap (default 15%) |
| `max_manager_discount_paise` | `INTEGER` | `NOT NULL DEFAULT 50000 CHECK (>= 0)` | Manager flat cap (default ₹500) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `cafe_operating_hours` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `day_of_week` | `SMALLINT` | `NOT NULL CHECK (0 <= x <= 6)` | `0 = Sunday .. 6 = Saturday` |
| `is_closed` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | |
| `open_time_local` | `TIME` | `NULL` | Cafe local time |
| `close_time_local` | `TIME` | `NULL` | Supports past-midnight handling in app |
| *Unique:* | — | `UNIQUE (cafe_id, day_of_week)` | One rule per day (extend later for split shifts) |

#### `users` *(Global — staff identities only, NOT customers)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `email` | `TEXT` | `NULL UNIQUE` | Lowercased; at least one of email/phone required (`CHECK`) |
| `phone_normalized` | `TEXT` | `NULL UNIQUE` | E.164 (`+91...`) |
| `full_name` | `TEXT` | `NOT NULL` | |
| `password_hash` | `TEXT` | `NOT NULL` | Argon2id hash |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | Global disable |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `cafe_memberships` *(Tenant — links `users` to authorized `cafes` + offline PIN)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `user_id` | `UUID` | `NOT NULL, FK -> users(id)` | |
| `role` | `staff_role` | `NOT NULL` | `OWNER`, `MANAGER`, `BARISTA_STAFF` |
| `permissions_json` | `JSONB` | `NOT NULL DEFAULT '{}'` | Fine-grained staff overrides (e.g., accept orders, stock-out) |
| `offline_pin_enabled` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Controls sync to registered devices |
| `offline_pin_hash` | `TEXT` | `NULL` | Argon2id/verifier hash (**never plaintext**) |
| `pin_version` | `INTEGER` | `NOT NULL DEFAULT 1` | Incremented on PIN reset/role change/revoke |
| `pin_locked_offline_until_reset` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Set after 15 failed offline attempts synced |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | Revoking blocks both online & next-sync offline |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | Audit timestamp |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Unique:* | — | `UNIQUE (cafe_id, user_id)` | One role per user per cafe |

#### `staff_sessions` *(Global w/ active `cafe_id`)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `user_id` | `UUID` | `NOT NULL, FK -> users(id)` | |
| `active_cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | Verified membership required |
| `token_hash` | `TEXT` | `NOT NULL UNIQUE` | SHA-256 of opaque 256-bit cookie token |
| `device_id` | `UUID` | `NULL, FK (active_cafe_id, device_id) -> devices` | Optional link to registered device |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | Immediate server-side revocation |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `last_seen_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `password_reset_tokens` *(Global — one-time staff/owner password reset)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `user_id` | `UUID` | `NOT NULL, FK -> users(id)` | Target staff/owner account |
| `cafe_id` | `UUID` | `NULL, FK -> cafes(id)` | Set for Owner-initiated staff reset; `NULL` for operator CLI owner recovery |
| `issued_by_user_id` | `UUID` | `NULL, FK -> users(id)` | `OWNER` who issued reset (`NULL` for CLI recovery) |
| `token_hash` | `TEXT` | `NOT NULL UNIQUE` | SHA-256 of 256-bit random token (**never plaintext**) |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Short TTL (30 min default) |
| `consumed_at` | `TIMESTAMPTZ` | `NULL` | One-time use |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `devices` *(Tenant — billing / kitchen tablets & PCs)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `device_code` | `TEXT` | `NOT NULL CHECK (device_code ~ '^[A-Z0-9]{2}$')` | **Exact 2-char code (`DEV2`)** e.g. `D1`, `D2`, `WB` (virtual online) |
| `label` | `TEXT` | `NOT NULL` | e.g., `"Front Counter PC"` |
| `device_type` | `device_type` | `NOT NULL` | `POS_COUNTER`, `KITCHEN_DISPLAY`, `SHARED_POS_KITCHEN` |
| `os_platform` | `TEXT` | `NOT NULL` | e.g., `'windows'`, `'android'`, `'web'` |
| `status` | `device_status` | `NOT NULL DEFAULT 'ACTIVE'` | `REVOKED` forces new `device_code` if re-enrolled |
| `is_virtual_online` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | `TRUE` for server-side `'WB'` invoice series |
| `last_heartbeat_at` | `TIMESTAMPTZ` | `NULL` | Updated every ~15s |
| `last_auth_sync_at` | `TIMESTAMPTZ` | `NULL` | Latest PIN verifier sync |
| `last_menu_version_synced` | `INTEGER` | `NULL` | Latest `version_number` confirmed cached |
| `persistent_storage_granted` | `BOOLEAN` | `NULL` | Reported by `navigator.storage.persist()` |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Unique:* | — | `UNIQUE (cafe_id, device_code)` | Prevents colliding invoice prefixes |

#### `printers` *(Tenant — swappable adapter config per device)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `device_id` | `UUID` | `NOT NULL, FK (cafe_id, device_id) -> devices` | Host device talking to printer |
| `name` | `TEXT` | `NOT NULL` | e.g., `"Bar KOT Printer"` |
| `printer_role` | `printer_role` | `NOT NULL` | `RECEIPT`, `KOT`, `BOTH` |
| `transport` | `printer_transport` | `NOT NULL` | `LAN_TCP`, `USB`, `BLUETOOTH`, `BROWSER_FALLBACK` |
| `connection_target` | `TEXT` | `NULL` | e.g., `192.168.1.50:9100`, spooler name, or BT address |
| `paper_width_mm` | `SMALLINT` | `NOT NULL DEFAULT 80 CHECK (x IN (58, 80))` | Standard thermal rolls |
| `model_name` | `TEXT` | `NULL` | Checked against tested-hardware list |
| `support_status` | `printer_support_status` | `NOT NULL DEFAULT 'UNTESTED_FALLBACK'` | Never mark `CERTIFIED` until physically tested |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

---

### 4.2 Menu & Menu Versioning

#### `menu_versions` *(Tenant — immutable snapshot anchor for offline sync)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `version_number` | `INTEGER` | `NOT NULL` | Monotonic per cafe (`1, 2, 3, ...`) |
| `is_published` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Only latest published serves public/POS |
| `snapshot_json` | `JSONB` | `NOT NULL` | Immutable serialized menu + prices + tax rates for exact offline mismatch verification |
| `published_by_user_id` | `UUID` | `NULL, FK -> users(id)` | |
| `published_at` | `TIMESTAMPTZ` | `NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Unique:* | — | `UNIQUE (cafe_id, version_number)` | |

#### `menu_categories` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `name` | `TEXT` | `NOT NULL` | |
| `sort_order` | `INTEGER` | `NOT NULL DEFAULT 0` | |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `menu_items` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `category_id` | `UUID` | `NOT NULL, FK (cafe_id, category_id) -> menu_categories` | |
| `name` | `TEXT` | `NOT NULL` | |
| `description` | `TEXT` | `NULL` | |
| `base_price_paise` | `INTEGER` | `NOT NULL CHECK (>= 0)` | Authoritative server price |
| `gst_rate_bps` | `INTEGER` | `NULL CHECK (0 <= x <= 2800)` | Nullable = inherit `cafe_settings.default_gst_bps` |
| `hsn_sac_code` | `TEXT` | `NULL` | Optional — confirm with CA (`OQ-06`) |
| `prep_time_min` | `INTEGER` | `NOT NULL DEFAULT 5 CHECK (>= 1)` | Drives pre-arrival `scheduled_prep_at` |
| `is_available` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | Live toggle |
| `available_from` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Prevents falsely flagging new items as "unpopular" |
| `is_veg` | `BOOLEAN` | `NULL` | Standard India cafe tag |
| `is_archived` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Soft-delete (keeps history intact) |
| `sort_order` | `INTEGER` | `NOT NULL DEFAULT 0` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `modifier_groups` *(Tenant — e.g., Size, Milk, Sugar)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `name` | `TEXT` | `NOT NULL` | |
| `min_select` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | `1` = required |
| `max_select` | `INTEGER` | `NOT NULL DEFAULT 1 CHECK (>= min_select)` | |
| `is_archived` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | |

#### `modifier_options` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `group_id` | `UUID` | `NOT NULL, FK (cafe_id, group_id) -> modifier_groups` | |
| `name` | `TEXT` | `NOT NULL` | e.g., `"Oat Milk"`, `"Large"` |
| `price_delta_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Additive price |
| `is_available` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | |
| `is_archived` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | |

#### `menu_item_modifier_groups` *(Tenant join)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `menu_item_id` | `UUID` | `NOT NULL, FK (cafe_id, menu_item_id) -> menu_items` | |
| `modifier_group_id` | `UUID` | `NOT NULL, FK (cafe_id, modifier_group_id) -> modifier_groups` | |
| `sort_order` | `INTEGER` | `NOT NULL DEFAULT 0` | |
| *PK:* | — | `PRIMARY KEY (cafe_id, menu_item_id, modifier_group_id)` | |

#### `menu_availability_logs` *(Tenant — supports Customer Insights Metric #5)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `menu_item_id` | `UUID` | `NOT NULL, FK (cafe_id, menu_item_id) -> menu_items` | |
| `is_available` | `BOOLEAN` | `NOT NULL` | New state |
| `changed_by_user_id` | `UUID` | `NULL, FK -> users(id)` | |
| `changed_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Indexed `(cafe_id, menu_item_id, changed_at)` |

---

### 4.3 Tables, Customers, Consent & Erasure

#### `cafe_tables` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `table_label` | `TEXT` | `NOT NULL` | e.g., `"T1"`, `"Patio-2"` |
| `qr_token_hash` | `TEXT` | `NOT NULL UNIQUE` | Opaque QR identifier (regenerable) |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | |
| *Unique:* | — | `UNIQUE (cafe_id, table_label)` | |

#### `table_sessions` *(Tenant — groups dine-in orders for 1 visit)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `table_id` | `UUID` | `NOT NULL, FK (cafe_id, table_id) -> cafe_tables` | |
| `opened_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `last_activity_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Updated on every order/payment event; drives auto-close |
| `payment_status` | `payment_status` | `NOT NULL DEFAULT 'UNPAID'` | Derived atomically from session `payments` + `refunds` |
| `discount_type` | `discount_type` | `NULL` | `FLAT_PAISE` or `PERCENT_BPS` (session-level bill discount) |
| `discount_value` | `INTEGER` | `NULL CHECK (>= 0)` | Raw flat paise or basis points |
| `discount_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Computed session discount applied before GST *(CA to confirm)* |
| `discount_reason` | `TEXT` | `NULL CHECK (length(x) <= 300)` | Mandatory when `discount_paise > 0` (`CHECK`) |
| `discount_applied_by_user_id` | `UUID` | `NULL, FK -> users(id)` | Audited |
| `closed_at` | `TIMESTAMPTZ` | `NULL` | Active while `NULL` |
| `closed_reason` | `table_session_close_reason` | `NULL` | `ALL_ORDERS_SETTLED`, `IDLE_TIMEOUT`, `STAFF_CLOSED`, `NEW_SESSION_REPLACED` |
| *Partial Unique Index:* | — | `UNIQUE (cafe_id, table_id) WHERE closed_at IS NULL` | **At most 1 active session per table** |

> **One bill & one invoice per table session:** All non-cancelled/non-rejected/non-expired orders attached to a `table_session_id` roll up into **one consolidated `invoices` row** and **session-scoped `payments` rows** (supporting Cash + UPI splits). Counter and online orders (`table_session_id IS NULL`) keep **one invoice each**.

> **Automatic table session closure (background ticker every 60s):**
> 1. **`ALL_ORDERS_SETTLED`:** All orders in session are terminal (`COMPLETED`/`CANCELLED`/`REJECTED`/`EXPIRED`) **and** settled (`PAID`/`VOIDED`/`WAIVED`/`REFUNDED`), and `now() >= last_activity_at + table_session_settled_close_min` (default 15 min — keeps guests ordering dessert inside the same visit).
> 2. **`IDLE_TIMEOUT`:** No active `PENDING_ACK`/`PENDING_ACCEPTANCE`/`NOT_YET`/`PREPARING`/`READY` order remains, and `now() >= last_activity_at + table_session_idle_close_min` (default 120 min).
> 3. **`STAFF_CLOSED`:** Staff manually clears/turns the table.

#### `customers` *(Tenant — isolated per cafe!)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `phone_normalized` | `TEXT` | `NULL` | E.164 (`+91...`); **nullable after erasure!** Authorized staff only (BR-11) |
| `display_name` | `TEXT` | `NULL` | Optional; **scrubbed on erasure** |
| `phone_verification_status` | `phone_verification_status` | `NOT NULL` | `VERIFIED_WHATSAPP`, `UNVERIFIED_COUNTER`, `ANONYMIZED` |
| `first_verified_at` | `TIMESTAMPTZ` | `NULL` | |
| `first_completed_visit_at` | `TIMESTAMPTZ` | `NULL` | Cached for fast segment checks (`Regular -> New -> Returning`) |
| `erased_at` | `TIMESTAMPTZ` | `NULL` | Non-null = tombstoned/anonymized record |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Partial Unique Index:* | — | `UNIQUE (cafe_id, phone_normalized) WHERE phone_normalized IS NOT NULL` | Same phone at Cafe A and Cafe B stay totally isolated |

#### `customer_sessions` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `customer_id` | `UUID` | `NOT NULL, FK (cafe_id, customer_id) -> customers` | |
| `token_hash` | `TEXT` | `NOT NULL UNIQUE` | SHA-256 of opaque cookie token |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `whatsapp_otp_challenges` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `phone_normalized` | `TEXT` | `NOT NULL` | Indexed for rate limiting |
| `otp_hash` | `TEXT` | `NOT NULL` | **Never store raw OTP** |
| `attempts` | `SMALLINT` | `NOT NULL DEFAULT 0 CHECK (x <= 5)` | Max verification attempts |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Short TTL (e.g., 5 min) |
| `consumed_at` | `TIMESTAMPTZ` | `NULL` | One-time use |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `consent_logs` *(Tenant — append-only, unbundled per DPDP)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `customer_id` | `UUID` | `NOT NULL, FK (cafe_id, customer_id) -> customers` | |
| `purpose` | `consent_purpose` | `NOT NULL` | Separate row per purpose |
| `granted` | `BOOLEAN` | `NOT NULL` | `TRUE` = opted in, `FALSE` = withdrawn/denied |
| `notice_version` | `TEXT` | `NOT NULL` | Tracks exact privacy notice shown |
| `source` | `TEXT` | `NOT NULL` | `'web_qr'`, `'whatsapp'`, `'counter'`, `'pre_arrival'` |
| `recorded_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Immutable event |

#### `data_erasure_requests` *(Tenant — DPDP Right to Erasure)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `customer_id` | `UUID` | `NOT NULL, FK (cafe_id, customer_id) -> customers` | |
| `status` | `erasure_status` | `NOT NULL DEFAULT 'REQUESTED'` | `REQUESTED` → `VERIFIED` → `COMPLETED` |
| `verified_via` | `TEXT` | `NULL` | e.g., `'whatsapp_otp'` |
| `requested_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | SLA target: 15 days (under statutory 90-day ceiling) |
| `completed_at` | `TIMESTAMPTZ` | `NULL` | |
| `handled_by_user_id` | `UUID` | `NULL, FK -> users(id)` | |
| `notes` | `TEXT` | `NULL` | No PII retained here |

---

### 4.4 Orders, Snapshots, Pre-Arrival & Kitchen

#### `orders` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `business_date` | `DATE` | `NOT NULL` | Cafe local date (Asia/Kolkata default) |
| `order_number` | `TEXT` | `NOT NULL` | **Device-scoped unique token `{DEV2}-{DAILY_SEQ}`** (e.g. `D1-001`, `D2-001`, `WB-001`) — zero collisions offline! |
| `channel` | `order_channel` | `NOT NULL` | `COUNTER`, `TAKEAWAY`, `TABLE_QR`, `PRE_ARRIVAL`, `DELIVERY` |
| `order_status` | `order_status` | `NOT NULL` | **Kept strictly separate from `payment_status`** |
| `payment_status` | `payment_status` | `NOT NULL DEFAULT 'UNPAID'` | Derived atomically from `payments` + `refunds` (Section 4.5) |
| `customer_id` | `UUID` | `NULL, FK (cafe_id, customer_id) -> customers` | `NULL` for anonymous counter bills |
| `table_id` | `UUID` | `NULL, FK (cafe_id, table_id) -> cafe_tables` | `TABLE_QR` / dine-in |
| `table_session_id` | `UUID` | `NULL, FK (cafe_id, table_session_id) -> table_sessions` | Groups multi-order sitting into 1 visit |
| `origin_device_id` | `UUID` | `NULL, FK (cafe_id, origin_device_id) -> devices` | Set for counter/offline bills |
| `ack_device_id` | `UUID` | `NULL, FK (cafe_id, ack_device_id) -> devices` | Device that acknowledged online order (D-09) |
| `menu_version_id` | `UUID` | `NULL, FK (cafe_id, menu_version_id) -> menu_versions` | **Nullable** so offline bills with unknown version are **never rejected** (flagged in `price_mismatch_flags`) |
| `client_menu_version_number` | `INTEGER` | `NULL` | Raw version number sent by offline device when syncing |
| `idempotency_key` | `UUID` | `NOT NULL` | Client-generated UUID (BR-08) |
| `tracking_token_hash` | `TEXT` | `NULL UNIQUE` | Signed/opaque token for customer status & <15s feedback |
| `receipt_qr_token_hash` | `TEXT` | `NULL UNIQUE` | Printed on receipt (48h window) for retroactive link/feedback |
| `subtotal_paise` | `INTEGER` | `NOT NULL CHECK (>= 0)` | Sum of items + modifiers before discount |
| `discount_type` | `discount_type` | `NULL` | `FLAT_PAISE` or `PERCENT_BPS` (order-level discount) |
| `discount_value` | `INTEGER` | `NULL CHECK (>= 0)` | Raw flat paise or basis points |
| `discount_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (0 <= x <= subtotal_paise)` | Computed pre-tax discount *(CA to confirm tax effect)* |
| `discount_reason` | `TEXT` | `NULL CHECK (length(x) <= 300)` | Mandatory when `discount_paise > 0` (`CHECK`) |
| `discount_applied_by_user_id` | `UUID` | `NULL, FK -> users(id)` | Staff who applied discount (audited!) |
| `delivery_fee_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | |
| `tax_total_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Sum of CGST + SGST (snapshot) |
| `total_paise` | `INTEGER` | `NOT NULL CHECK (>= 0)` | Final payable in integer paise |
| `tax_pricing_mode_snapshot` | `tax_pricing_mode` | `NOT NULL` | Snapshot at sale |
| `is_suspicious_flagged` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | BR-04 audit flag |
| `is_first_time_order` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | BR-05 audit flag |
| `created_offline` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | D-06 |
| `created_by_user_id` | `UUID` | `NULL, FK -> users(id)` | Staff who punched counter bill |
| `created_by_revoked_staff` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Flagged if staff revoked before offline sync |
| `delivery_address` | `TEXT` | `NULL CHECK (length(x) <= 500)` | Delivery only; scrub on erasure |
| `delivery_landmark` | `TEXT` | `NULL CHECK (length(x) <= 200)` | Delivery only |
| `customer_note` | `TEXT` | `NULL CHECK (length(x) <= 300)` | Escaped before display (BR-12) |
| `cancel_reject_reason` | `cancel_reject_reason` | `NULL` | Standardized enum |
| `cancel_reject_note` | `TEXT` | `NULL CHECK (length(x) <= 300)` | Mandatory for Manager overrides |
| `ack_deadline_at` | `TIMESTAMPTZ` | `NULL` | `created_at + device_ack_timeout_sec` (D-09) |
| `device_acknowledged_at` | `TIMESTAMPTZ` | `NULL` | |
| `confirmed_at` | `TIMESTAMPTZ` | `NULL` | Stamped **only** after cafe device ACK (D-09) |
| `promised_ready_at` | `TIMESTAMPTZ` | `NULL` | For prep overrun analytics |
| `preparing_started_at` | `TIMESTAMPTZ` | `NULL` | Customer cancel cutoff (BR-07) |
| `ready_at` | `TIMESTAMPTZ` | `NULL` | Kitchen one-tap `Ready` |
| `completed_at` | `TIMESTAMPTZ` | `NULL` | Handed over / served / delivered |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Unique:* | — | `UNIQUE (cafe_id, idempotency_key)`<br>`UNIQUE (cafe_id, business_date, order_number)` | **Hard DB duplicate prevention (BR-08) & offline-safe kitchen order numbers** |
| *Indexes:* | — | `(cafe_id, order_status, created_at)`<br>`(cafe_id, customer_id, completed_at)`<br>`(ack_deadline_at) WHERE order_status = 'PENDING_ACK'`<br>`(cafe_id, customer_id) WHERE payment_status IN ('UNPAID', 'PARTIALLY_PAID', 'FAILED')` | Fast kitchen queue, segments, 60s expiry ticker, BR-06 check |

#### `order_items` *(Tenant — immutable sale-time snapshots!)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `order_id` | `UUID` | `NOT NULL, FK (cafe_id, order_id) -> orders` | |
| `menu_item_id` | `UUID` | `NULL, FK (cafe_id, menu_item_id) -> menu_items` | Kept for analytics; nullable only if future import |
| `item_name_snapshot` | `TEXT` | `NOT NULL` | **Name at time of sale** |
| `unit_price_paise_snapshot` | `INTEGER` | `NOT NULL CHECK (>= 0)` | **Base price at time of sale** |
| `quantity` | `INTEGER` | `NOT NULL CHECK (>= 1)` | |
| `modifiers_total_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Per-unit modifier sum |
| `line_discount_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | |
| `tax_rate_bps_snapshot` | `INTEGER` | `NOT NULL CHECK (0 <= x <= 2800)` | **GST rate at time of sale** |
| `cgst_paise_snapshot` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Split tax snapshot (**CA to confirm rounding**) |
| `sgst_paise_snapshot` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | |
| `hsn_sac_snapshot` | `TEXT` | `NULL` | Optional snapshot |
| `line_total_paise` | `INTEGER` | `NOT NULL CHECK (>= 0)` | Authoritative line total |
| `prep_time_min_snapshot` | `INTEGER` | `NOT NULL CHECK (>= 1)` | Used to compute `scheduled_prep_at` |
| `item_note` | `TEXT` | `NULL CHECK (length(x) <= 200)` | Escaped before display (BR-12) |

#### `order_item_modifiers` *(Tenant — immutable modifier snapshots)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `order_item_id` | `UUID` | `NOT NULL, FK (cafe_id, order_item_id) -> order_items` | |
| `modifier_option_id` | `UUID` | `NULL, FK (cafe_id, modifier_option_id) -> modifier_options` | For preference analytics |
| `group_name_snapshot` | `TEXT` | `NOT NULL` | e.g., `"Milk"` |
| `option_name_snapshot` | `TEXT` | `NOT NULL` | e.g., `"Oat Milk"` |
| `price_delta_paise_snapshot` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | |

#### `pre_arrival_details` *(Tenant — 1:1 with pre-arrival `orders`)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `order_id` | `UUID` | `PK` | Also `UNIQUE (cafe_id, order_id)` |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `FK (cafe_id, order_id) -> orders` |
| `arrival_window_start` | `TIMESTAMPTZ` | `NOT NULL` | 5-min window start |
| `arrival_window_end` | `TIMESTAMPTZ` | `NOT NULL CHECK (arrival_window_end = arrival_window_start + interval '5 minutes')` | **DB-enforced 5-minute window (D-05)!** |
| `scheduled_prep_at` | `TIMESTAMPTZ` | `NOT NULL` | Indexed `(scheduled_prep_at)` for 15s auto-promote ticker |
| `live_location_opted_in` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Foreground only while page open |
| `is_approaching` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | **Stage 1 display-only badge — does NOT change `scheduled_prep_at`** |
| `approx_distance_meters` | `INTEGER` | `NULL CHECK (>= 0)` | Ephemeral coarse value; **cleared on order finish!** |
| `last_location_ping_at` | `TIMESTAMPTZ` | `NULL` | **Cleared on order finish** (no GPS history kept!) |
| `customer_arrived_at` | `TIMESTAMPTZ` | `NULL` | Set when customer taps `"I've arrived"` |

#### `order_status_events` *(Tenant — append-only transition timeline)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `BIGSERIAL` | `PK` | Monotonic ID useful for SSE `Last-Event-ID`! |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `order_id` | `UUID` | `NOT NULL, FK (cafe_id, order_id) -> orders` | |
| `from_status` | `order_status` | `NULL` | `NULL` on creation |
| `to_status` | `order_status` | `NOT NULL` | |
| `actor_type` | `TEXT` | `NOT NULL` | `'SYSTEM'`, `'CUSTOMER'`, `'STAFF'` |
| `actor_user_id` | `UUID` | `NULL, FK -> users(id)` | |
| `device_id` | `UUID` | `NULL, FK (cafe_id, device_id) -> devices` | |
| `reason` | `TEXT` | `NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Indexed `(cafe_id, id)` for SSE catch-up |

---

### 4.5 Invoice Series, Invoices, Payments, Refunds & Offline Sync

#### `invoice_series` *(Tenant — separate consecutive series per device & FY)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `device_id` | `UUID` | `NOT NULL, FK (cafe_id, device_id) -> devices` | Includes virtual `'WB'` device for online orders |
| `financial_year` | `TEXT` | `NOT NULL CHECK (financial_year ~ '^[0-9]{4}$')` | Compact 4-char `FY4`, e.g. `'2627'` (`Apr 1, 2026 – Mar 31, 2027`) |
| `prefix` | `TEXT` | `NOT NULL CHECK (prefix ~ '^[A-Z0-9]{4}/[0-9]{4}$')` | `{CAFE2}{DEV2}/{FY4}` (e.g., `A1D1/2627`) |
| `last_sequence_number` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (0 <= x <= 999999)` | Up to `999999` per device per FY |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Unique:* | — | `UNIQUE (cafe_id, device_id, financial_year)` | **No series collisions across devices or years** |

#### `invoices` *(Tenant — XOR: 1 per `order` OR 1 per `table_session`)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `order_id` | `UUID` | `NULL, FK (cafe_id, order_id) -> orders` | Counter & online orders (`table_session_id` must be `NULL`) |
| `table_session_id` | `UUID` | `NULL, FK (cafe_id, table_session_id) -> table_sessions` | Consolidated bill for **all** orders in a table session (`order_id` must be `NULL`) |
| `invoice_series_id` | `UUID` | `NOT NULL, FK (cafe_id, invoice_series_id) -> invoice_series` | |
| `device_id` | `UUID` | `NOT NULL, FK (cafe_id, device_id) -> devices` | |
| `gstin` | `TEXT` | `NULL` | Snapshot from `cafes.gstin` (guards uniqueness across cafes sharing 1 GSTIN!) |
| `financial_year` | `TEXT` | `NOT NULL CHECK (financial_year ~ '^[0-9]{4}$')` | `FY4` e.g. `'2627'` |
| `sequence_number` | `INTEGER` | `NOT NULL CHECK (1 <= x <= 999999)` | Consecutive within `(cafe_id, device_id, financial_year)` |
| `invoice_number` | `TEXT` | `NOT NULL CHECK (length(invoice_number) <= 16)` | **`{CAFE2}{DEV2}/{FY4}/{SEQ6}` — exact 16 chars max up to `999999` (CA to confirm!)** |
| `taxable_amount_paise` | `INTEGER` | `NOT NULL CHECK (>= 0)` | |
| `discount_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Snapshot of discount applied pre-tax |
| `cgst_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | |
| `sgst_paise` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | |
| `total_paise` | `INTEGER` | `NOT NULL CHECK (>= 0)` | |
| `issued_at` | `TIMESTAMPTZ` | `NOT NULL` | Local sale timestamp preserved on offline sync |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Server persist time |
| *Check (XOR):* | — | `CHECK ((order_id IS NOT NULL) <> (table_session_id IS NOT NULL))` | **Exactly one billing target: single order OR table session** |
| *Unique:* | — | `UNIQUE (cafe_id, order_id) WHERE order_id IS NOT NULL`<br>`UNIQUE (cafe_id, table_session_id) WHERE table_session_id IS NOT NULL`<br>`UNIQUE (cafe_id, device_id, financial_year, sequence_number)`<br>`UNIQUE (cafe_id, invoice_number)`<br>`UNIQUE (gstin, invoice_number) WHERE gstin IS NOT NULL` | **1 invoice per order OR 1 per table session; zero collisions** |

#### `payments` *(Tenant — XOR: `order` OR `table_session`; supports split payments)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `order_id` | `UUID` | `NULL, FK (cafe_id, order_id) -> orders` | Counter & online orders |
| `table_session_id` | `UUID` | `NULL, FK (cafe_id, table_session_id) -> table_sessions` | Consolidated payment(s) for all orders in session |
| `method` | `payment_method` | `NOT NULL` | `CASH`, `UPI` (Stage 1) |
| `status` | `payment_status` | `NOT NULL` | Row state: `UNPAID`, `PENDING_VERIFICATION`, `PAID`, `FAILED`, `VOIDED`, `WAIVED`, `REFUND_PENDING`, `REFUNDED` |
| `amount_paise` | `INTEGER` | `NOT NULL CHECK (>= 0)` | Partial amount for split payment |
| `upi_reference` | `TEXT` | `NULL CHECK (length(x) <= 64)` | Optional UTR / last 4 digits from customer |
| `verified_by_user_id` | `UUID` | `NULL, FK -> users(id)` | Staff who verified cash/UPI (BR-02) |
| `verified_at` | `TIMESTAMPTZ` | `NULL` | |
| `waived_by_user_id` | `UUID` | `NULL, FK -> users(id)` | **Manager/Owner only (D-10)** |
| `waived_reason` | `TEXT` | `NULL CHECK (length(x) <= 300)` | Mandatory when `status = 'WAIVED'` (`CHECK`) |
| `waived_at` | `TIMESTAMPTZ` | `NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Check (XOR):* | — | `CHECK ((order_id IS NOT NULL) <> (table_session_id IS NOT NULL))` | **Either single order OR table session** |

> **Exact derivation rule for `orders.payment_status` & `table_sessions.payment_status` (recomputed atomically on every payment/refund change):**
> For a standalone order, use `orders.total_paise` and `payments` where `order_id = X`. For a table session, use `session_total = SUM(orders.total_paise WHERE order_status NOT IN ('CANCELLED','REJECTED','EXPIRED')) - table_sessions.discount_paise` and `payments` where `table_session_id = S` — and **mirror the derived status down to each active order in the session inside the same transaction!**
> Let `paid_sum = SUM(amount_paise WHERE status = 'PAID')`, `refunded_sum = SUM(refunds.amount_paise)`, `waived_sum = SUM(amount_paise WHERE status = 'WAIVED')`. Evaluate strictly in order:
> 1. Any `payment.status = 'REFUND_PENDING'` → **`REFUND_PENDING`**
> 2. `paid_sum > 0` AND `refunded_sum >= paid_sum` → **`REFUNDED`**
> 3. `paid_sum >= orders.total_paise` (includes ₹0 orders) → **`PAID`** *(app rejects overpayments)*
> 4. `paid_sum + waived_sum >= orders.total_paise` AND `waived_sum > 0` → **`WAIVED`**
> 5. `0 < paid_sum < orders.total_paise` → **`PARTIALLY_PAID`** *(blocks new advance orders on terminal/no-show!)*
> 6. Any `payment.status = 'PENDING_VERIFICATION'` → **`PENDING_VERIFICATION`**
> 7. Any `payment.status = 'FAILED'` → **`FAILED`**
> 8. Order cancelled pre-prep / rejected / expired and all payments `VOIDED` → **`VOIDED`**
> 9. Otherwise → **`UNPAID`**

#### `refunds` *(Tenant — manual Stage 1 refund records)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `payment_id` | `UUID` | `NOT NULL, FK (cafe_id, payment_id) -> payments` | |
| `amount_paise` | `INTEGER` | `NOT NULL CHECK (> 0)` | |
| `method` | `payment_method` | `NOT NULL` | `CASH`, `UPI` |
| `reference` | `TEXT` | `NULL CHECK (length(x) <= 64)` | Optional UPI txn ref |
| `reason` | `TEXT` | `NOT NULL CHECK (length(x) <= 300)` | Mandatory |
| `refunded_by_user_id` | `UUID` | `NOT NULL, FK -> users(id)` | **Manager/Owner only** |
| `refunded_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `offline_sync_batches` *(Tenant)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | `UNIQUE (cafe_id, id)` |
| `device_id` | `UUID` | `NOT NULL, FK (cafe_id, device_id) -> devices` | |
| `batch_idempotency_key` | `UUID` | `NOT NULL` | Deduplicates retried batch uploads |
| `bills_received` | `INTEGER` | `NOT NULL DEFAULT 0` | |
| `bills_deduped` | `INTEGER` | `NOT NULL DEFAULT 0` | |
| `bills_flagged` | `INTEGER` | `NOT NULL DEFAULT 0` | Price/version mismatches |
| `status` | `sync_batch_status` | `NOT NULL` | |
| `uploaded_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Unique:* | — | `UNIQUE (cafe_id, batch_idempotency_key)` | |

#### `price_mismatch_flags` *(Tenant — offline sync reconciliation)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `order_id` | `UUID` | `NOT NULL, FK (cafe_id, order_id) -> orders` | `UNIQUE (cafe_id, order_id)` |
| `sync_batch_id` | `UUID` | `NOT NULL, FK (cafe_id, sync_batch_id) -> offline_sync_batches` | |
| `client_menu_version_id` | `UUID` | `NULL, FK (cafe_id, client_menu_version_id) -> menu_versions` | `NULL` if offline version was unknown |
| `client_menu_version_number` | `INTEGER` | `NULL` | Raw version reported by device |
| `server_menu_version_id` | `UUID` | `NOT NULL, FK (cafe_id, server_menu_version_id) -> menu_versions` | Latest expected version |
| `mismatch_reason` | `mismatch_reason` | `NOT NULL` | `PRICE_DIFF`, `TAX_DIFF`, `STALE_MENU_VERSION`, `UNKNOWN_MENU_VERSION`, `ITEM_NOT_FOUND` |
| `billed_total_paise` | `INTEGER` | `NOT NULL` | Real money collected offline |
| `expected_total_paise` | `INTEGER` | `NOT NULL` | Server calculation |
| `diff_details_json` | `JSONB` | `NOT NULL` | Item-level price/tax diffs |
| `acknowledged_by_user_id` | `UUID` | `NULL, FK -> users(id)` | Manager/Owner review before day-end close |
| `acknowledged_note` | `TEXT` | `NULL` | |
| `acknowledged_at` | `TIMESTAMPTZ` | `NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

#### `day_end_closings` *(Tenant — daily cash/UPI & sync reconciliation)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `business_date` | `DATE` | `NOT NULL` | Cafe local date |
| `status` | `day_end_status` | `NOT NULL DEFAULT 'OPEN'` | `OPEN`, `CLOSED` |
| `expected_cash_paise` | `INTEGER` | `NOT NULL DEFAULT 0` | Verified cash minus cash refunds |
| `counted_cash_paise` | `INTEGER` | `NULL CHECK (>= 0)` | Entered by Manager/Owner |
| `cash_variance_paise` | `INTEGER` | `NULL` | `counted - expected` |
| `expected_upi_paise` | `INTEGER` | `NOT NULL DEFAULT 0` | Verified UPI minus UPI refunds |
| `total_sales_paise` | `BIGINT` | `NOT NULL DEFAULT 0` | Completed orders total |
| `total_tax_paise` | `BIGINT` | `NOT NULL DEFAULT 0` | CGST + SGST |
| `total_refunds_paise` | `INTEGER` | `NOT NULL DEFAULT 0` | |
| `total_waived_paise` | `INTEGER` | `NOT NULL DEFAULT 0` | |
| `unsynced_bills_reported_count` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Device-reported unsynced bills at close |
| `unacknowledged_mismatch_count` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Must be `0` unless override reason given |
| `unclosed_orders_count` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Open orders at close |
| `unsettled_sessions_count` | `INTEGER` | `NOT NULL DEFAULT 0 CHECK (>= 0)` | Open/unsettled table sessions at close |
| `override_reason` | `TEXT` | `NULL CHECK (length(x) <= 300)` | Mandatory if closing with unsynced bills or mismatches |
| `closed_by_user_id` | `UUID` | `NULL, FK -> users(id)` | **Manager/Owner only** |
| `closed_at` | `TIMESTAMPTZ` | `NULL` | |
| `notes` | `TEXT` | `NULL CHECK (length(x) <= 500)` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Unique:* | — | `UNIQUE (cafe_id, business_date)` | |

---

### 4.6 Feedback, Notifications Outbox & Audit Log

#### `feedback` *(Tenant — <15-second flow)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `order_id` | `UUID` | `NULL, FK (cafe_id, order_id) -> orders` | Nullable if anonymous table tent QR |
| `customer_id` | `UUID` | `NULL, FK (cafe_id, customer_id) -> customers` | Scrubbed on erasure if needed |
| `is_verified_order` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | `TRUE` when linked to valid order token |
| `rating` | `feedback_rating` | `NOT NULL` | `POOR`, `OKAY`, `LOVED` |
| `tags` | `TEXT[]` | `NOT NULL DEFAULT '{}'` | Quick-tap chips |
| `suggestion_text` | `TEXT` | `NULL CHECK (length(x) <= 200)` | PII-scrubbed; escaped on display (BR-12) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| *Partial Unique Index:* | — | `UNIQUE (cafe_id, order_id) WHERE order_id IS NOT NULL` | One feedback submission per order |

#### `notification_outbox` *(Tenant — reliable async WhatsApp/status dispatch)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `channel` | `notification_channel` | `NOT NULL` | `WHATSAPP`, `WEB_STATUS` |
| `template_key` | `TEXT` | `NOT NULL` | e.g., `'order_confirmed'`, `'order_expired'` (**NEVER raw OTP!**) |
| `recipient_phone` | `TEXT` | `NULL` | **Scrubbed on delivery/TTL AND on customer erasure** |
| `payload_json` | `JSONB` | `NOT NULL` | Non-sensitive template vars only — **ZERO raw OTPs allowed** |
| `status` | `notification_status` | `NOT NULL DEFAULT 'PENDING'` | |
| `attempts` | `SMALLINT` | `NOT NULL DEFAULT 0` | Exponential backoff |
| `next_attempt_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Indexed for worker |
| `provider_message_id` | `TEXT` | `NULL` | Idempotent webhook matching |
| `last_error` | `TEXT` | `NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `sent_at` | `TIMESTAMPTZ` | `NULL` | |

#### `audit_logs` *(Tenant — append-only immutable trail)*
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `BIGSERIAL` | `PK` | |
| `cafe_id` | `UUID` | `NOT NULL, FK -> cafes(id)` | |
| `actor_user_id` | `UUID` | `NULL, FK -> users(id)` | `NULL` for system actions |
| `actor_role` | `TEXT` | `NULL` | Snapshot role at time of action |
| `device_id` | `UUID` | `NULL, FK (cafe_id, device_id) -> devices` | |
| `action` | `TEXT` | `NOT NULL` | e.g., `'order.cancel_ready'`, `'payment.waive'`, `'offline.ack_mismatch'`, `'staff.pin_failed'` |
| `entity_type` | `TEXT` | `NOT NULL` | e.g., `'order'`, `'payment'`, `'menu_item'` |
| `entity_id` | `UUID` | `NULL` | |
| `reason` | `TEXT` | `NULL` | |
| `metadata_json` | `JSONB` | `NOT NULL DEFAULT '{}'` | Before/after diffs (**no raw PII/PINs/OTPs!**) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | App DB role gets `INSERT`/`SELECT` **only** (no `UPDATE`/`DELETE`!) |
| *Index:* | — | `(cafe_id, created_at DESC)`, `(cafe_id, entity_type, entity_id)` | |

---

## 5. Business Rule Enforcement Map (`BR-01` – `BR-22`)

| Rule | Short Description | Enforcement Layer | Exact Mechanism |
|---|---|---|---|
| **BR-01** | Cafe's own UPI QR or cash | **Both** | DB enum `payment_method` (`CASH`, `UPI`); app displays cafe's UPI QR. |
| **BR-02** | Staff verify UPI and mark paid | **Both** | App RBAC check on payment verify route; DB records `verified_by_user_id`, `verified_at`. |
| **BR-03** | No auto payment confirmation | **Application** | No payment webhook/gateway auto-sets `PAID` in Stage 1. |
| **BR-04** | Suspicious table orders wait for acceptance (never auto-blocked) | **Application** (+ DB flag) | App evaluates `cafe_settings.suspicious_*` thresholds → routes to `PENDING_ACCEPTANCE` + sets `is_suspicious_flagged = true`. |
| **BR-05** | First-time customer & all delivery orders require staff acceptance | **Application** (+ DB flag) | App checks prior completed orders & `channel = 'DELIVERY'` → forces `PENDING_ACCEPTANCE`. |
| **BR-06** | Unsettled unpaid orders block new advance orders | **Application** (+ DB index) | App runs indexed query on `(cafe_id, customer_id) WHERE payment_status IN ('UNPAID','PARTIALLY_PAID','FAILED')` checking terminal/owed states (PRD §5.3) inside checkout transaction. |
| **BR-07** | Customers cancel only before `PREPARING` | **Application** (+ DB atomic update) | Conditional SQL `UPDATE orders SET order_status='CANCELLED' WHERE id=$1 AND customer_id=$2 AND order_status IN ('PENDING_ACK','PENDING_ACCEPTANCE','NOT_YET')`. |
| **BR-08** | Duplicate Wi-Fi/offline requests never duplicate orders | **Database** | `UNIQUE (cafe_id, idempotency_key)` on `orders` + `UNIQUE (cafe_id, batch_idempotency_key)` on `offline_sync_batches`. |
| **BR-09** | Prices always calculated & validated on server | **Application** (+ DB snapshots) | Server ignores client prices on online orders and reads authoritative `menu_items`/`modifier_options` (+ writes immutable snapshot columns); offline bills validated against `menu_versions.snapshot_json` with mismatch flagging. |
| **BR-10** | Customers see only their own orders | **Application** | Every customer route filters strictly by `(cafe_id, customer_id)` from verified customer session or hashed `tracking_token_hash`. |
| **BR-11** | Customer phones accessible only to authorized staff | **Application** | DTO projection excludes `phone_normalized` from unauthorized roles/public responses + Pino log redaction. |
| **BR-12** | Customer text escaped before display | **Application** | Zod length validation on input + strict output escaping in frontend/templates (never raw HTML). |
| **BR-13** | Manual owner WhatsApp offers only to consented customers | **Application** (+ DB log) | Owner export/list filters strictly on latest `consent_logs` row where `purpose = 'MARKETING_OPT_IN' AND granted = true`. |
| **BR-14** | Delivery orders in scope, always require acceptance | **Application** | Same as BR-05; gated per cafe by `cafe_settings.direct_delivery_enabled`. |
| **BR-15** | Browse without login; WhatsApp verify for self-service ordering | **Application** | Public menu routes skip auth; self-service `POST /orders` requires valid `customer_sessions` token issued after `whatsapp_otp_challenges` check. |
| **BR-16** | Pay-at-pickup per-cafe setting; BR-04/05/06 still apply | **Both** | `cafe_settings.pay_at_pickup_enabled` column; app always runs BR-04/05/06 regardless of toggle. |
| **BR-17** | 5-min window, optional foreground live location (display-only in Stage 1), `"I've arrived"`, no background GPS | **Both** | DB `CHECK (arrival_window_end = arrival_window_start + interval '5 minutes')`; app only sets `is_approaching` and clears `approx_distance_meters` / `last_location_ping_at` on completion. |
| **BR-18** | Offline counter billing + KOT + idempotent sync + mismatch flags | **Both** | `devices`, `printers`, `menu_versions.snapshot_json`, `UNIQUE (cafe_id, idempotency_key)`, `price_mismatch_flags`; app handles IndexedDB outbox & reconciliation. |
| **BR-19** | Online ordering pauses while cafe is offline | **Application** (+ DB columns) | Checkout checks `cafes.online_status = 'ONLINE' AND manual_offline_override = false` inside transaction. |
| **BR-20** | Segments: `Regular → New → Returning` + 60-min visits | **Application** (+ DB indexes) | Analytics query groups orders by `(customer_id, table_session_id / cafe_settings.visit_grouping_window_min)` and evaluates `Regular` (`>= regular_visit_threshold_30d`) → `New` → `Returning`. |
| **BR-21** | Confirmed only after 60s cafe device ACK; else `EXPIRED` | **Both** | DB stores `ack_deadline_at`, `device_acknowledged_at`, `confirmed_at` + partial index; 5s ticker transitions stale `PENDING_ACK` → `EXPIRED`. |
| **BR-22** | Only Manager/Owner cancel `READY` or settle/waive no-show; no `QUEUED` | **Both** | DB enum omits `QUEUED`; `CHECK` enforces `waived_reason IS NOT NULL` when `status = 'WAIVED'`; app RBAC enforces `MANAGER`/`OWNER` only + writes `audit_logs`. |

---

## 6. Data Erasure & Anonymization Behavior (DPDP)

When a `data_erasure_requests` record is verified and completed, run **all** of these inside **one transaction** (full inventory in [SECURITY.md](SECURITY.md) §5.2):
1. `customers`: set `phone_normalized = NULL`, `display_name = NULL`, `phone_verification_status = 'ANONYMIZED'`, `erased_at = now()`.
2. `customer_sessions`: revoke all active sessions for `(cafe_id, customer_id)`.
3. **`whatsapp_otp_challenges`**: **hard-delete all rows** matching `(cafe_id, phone_normalized)` (expired OTP challenges are also purged continuously by a daily cleanup job).
4. **`notification_outbox`**: set `recipient_phone = NULL` and scrub any phone/address keys in `payload_json` matching the erased phone (raw OTPs are **never** stored here!).
5. `orders`: nullify `delivery_address`/`delivery_landmark` and scrub PII patterns in `customer_note` (keep `subtotal_paise`, `tax_total_paise`, `total_paise`, `invoices`, and `order_items` snapshots untouched for GST/accounting integrity!).
6. `feedback`: scrub any PII patterns in `suggestion_text` (keep `rating` and `tags` aggregates).
7. `consent_logs`: append withdrawal row `granted = false` (references anonymized `customer_id` only; no phone stored).
8. `audit_logs`: append `'customer.erased'` referencing only `customer_id` (policy: no customer phone numbers ever written to `audit_logs`).

---

## 7. Open Schema / Compliance Issues

1. **GST invoice format & tax rounding (`OQ-06`):** Exact invoice number string format (GST Rule 46(b) **max 16 chars**), CGST/SGST paise half-up rounding per-line vs per-invoice, HSN/SAC requirements, and cancelled-bill handling **must be confirmed by a CA/accountant before live billing**.
2. **Composite FK support in Prisma:** Confirm exact Prisma schema syntax for multi-column unique/foreign keys (`@@unique([cafeId, id])` + `fields: [cafeId, ...], references: [cafeId, id]`) and partial indexes (which require raw SQL inside migrations) when creating the first Prisma migration in the backend milestone.
3. **DPDP backup retention:** Confirm with legal counsel how encrypted PostgreSQL backups containing pre-erasure phone numbers should be rotated/documented.
4. **Cross-device clock drift:** Re-verify how `offline_sync_batches` handles `issued_at` when a cafe device clock is wrong (store both `issued_at_local` and server `created_at`).
