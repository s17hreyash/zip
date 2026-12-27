# .ZIP — Development Roadmap (Stage 1 Milestones)

> **Status:** Planning baseline (**documentation only — no code implemented yet**).
> **Order rule:** Small milestones in strict **dependency order**, aligned with [HANDOFF.md](HANDOFF.md) §7 & §15.7 (**plain test screens are built right after ordering, pre-arrival, and kitchen backend work — Milestone M7**).
> **Verification rule:** No milestone is complete until **every acceptance test** listed for it passes against a real PostgreSQL test database (plus manual checks where noted).

---

## 1. Testing Strategy

1. **Unit tests (Vitest):** Pure domain logic — integer paise pricing, tax rounding placeholder, segment ordering (`Regular → New → Returning`), 60-minute visit grouping, invoice 16-char formatting, payment status derivation, state-machine transition guards.
2. **Integration tests (Vitest + Fastify `inject` + real test PostgreSQL DB):** Every API endpoint, composite FK cross-cafe rejection, RBAC matrix (including Owner-only UPI & Manager/Owner-only `READY` cancel / waive), concurrency races (`SELECT ... FOR UPDATE`), idempotency replays, 60s ACK expiry, pre-arrival promotion, offline sync unknown-version flagging, day-end close blocks, and DPDP erasure sweep.
3. **Security tests:** Spoofed prices rejected, customer sees only own orders, unauthorized staff denied phone numbers, XSS strings preserved safely without HTML execution, zero raw OTPs in `notification_outbox` or logs.
4. **Manual / hardware tests:** Real Android + iPhone browser flows, real UPI QR display, offline airplane-mode simulation, and physical thermal printer certification (before declaring any printer combo supported!).

---

## 2. Stage 1 Milestones (Dependency Order)

```mermaid
flowchart LR
    M0["M0: Repo & DB Foundation"] --> M1["M1: Auth, RBAC & Audit"]
    M1 --> M2["M2: Cafes, Devices, Printers & Menu"]
    M2 --> M3["M3: Customers, Mock WA OTP & Consent"]
    M3 --> M4["M4: Orders, State Machine & 60s ACK"]
    M4 --> M5["M5: Pre-Arrival & Kitchen SSE"]
    M4 --> M6["M6: Payments, Splits, Invoices & Day-End"]
    M5 --> M7["M7: Plain Test Screens (D-07)"]
    M6 --> M7
    M7 --> M75["M7.5: Fast Counter Billing & Browser Print"]
    M6 --> M8["M8: Offline Sync & PIN Unlock"]
    M75 --> M8
    M8 --> M9["M9: Printing Adapters & Cert"]
    M8 --> M10["M10: Feedback, Erasure & Basic Reports"]
    M9 --> M11["M11: Hardening & Trial Readiness"]
    M10 --> M11
```

---

### **M0 — Project & Database Foundation**
- **Depends on:** Founder approval of Stage 1 architecture docs.
- **Scope:** Node.js 22+ + TypeScript + Fastify skeleton, Zod env validation, Pino logger with PII redaction, Prisma + PostgreSQL setup (local dev + isolated test DB), Stage 1 initial migration (enums, composite FKs `(cafe_id, id)`, `CHECK` constraints, partial unique indexes), `/health/live` & `/health/ready`, Vitest runner.
- **Runnable Acceptance Tests:**
  - `GET /health/live` and `/health/ready` return `200` when DB is up; `/health/ready` returns `503` when DB unreachable.
  - Direct SQL/Prisma test attempting to insert an `order` in Cafe A referencing a `menu_item` from Cafe B **fails with FK violation**.
  - Missing required env var crashes startup loudly with Zod error; zero secrets logged.
  - Inserting an invoice number > 16 chars fails PostgreSQL `CHECK` constraint.

### **M1 — Staff Authentication, Multi-Cafe RBAC & Audit Log**
- **Depends on:** M0.
- **Scope:** `users`, `cafe_memberships`, `staff_sessions`, `password_reset_tokens`, Argon2id password hashing, `__Host-zip_staff` cookie auth, login/logout/me/switch-cafe, RBAC permission middleware, **secure `setup:cafe` CLI (first owner, no default passwords)**, **Owner-only staff password reset token**, **operator `recover:owner` CLI**, rate limiting, append-only `audit_logs` service (verify DB role cannot `UPDATE`/`DELETE` `audit_logs`).
- **Runnable Acceptance Tests:**
  - Wrong password returns `401`; valid login sets `HttpOnly`, `Secure`, `SameSite=Lax` cookie and stores **only SHA-256 hash** in `staff_sessions`.
  - Logged-out or deactivated staff cookie immediately returns `401`.
  - Staff assigned only to Cafe A attempting `switch-cafe` to Cafe B returns `403`.
  - `BARISTA_STAFF` calling a `MANAGER`-only or `OWNER`-only route returns `403`.
  - Every role/membership change writes an immutable `audit_logs` row.

### **M2 — Cafe Settings, UPI, Hours, Tables, Devices, Printers & Menu Versioning**
- **Depends on:** M1.
- **Scope:** `cafes`, `cafe_settings` (incl. `upi_id`/`upi_payee_name`), `cafe_operating_hours`, `cafe_tables` (opaque QR token), `devices` (2-char `device_code`), `printers`, `menu_categories`, `menu_items`, `modifier_groups`/`options`, `menu_availability_logs`, immutable `menu_versions` publish snapshot, public `/public/:cafeSlug/menu`.
- **Runnable Acceptance Tests:**
  - `MANAGER` attempting `PATCH /staff/cafe/upi` returns `403`; `OWNER` succeeds and writes before/after `audit_logs` entry.
  - Two cafes sharing the **same `gstin`** cannot reuse the same 2-char `invoice_cafe_code` (`409`/DB unique error).
  - `device_code` `"ABC"` or `"d1"` rejected by validation (`^[A-Z0-9]{2}$`).
  - `GET /public/:cafeSlug/menu` works with **no auth cookie** and exposes zero internal secrets/PII.
  - Publishing menu creates immutable `versionNumber + 1` snapshot; editing an item price afterward does **not** mutate old `menu_versions.snapshot_json`.
  - Toggling item availability inserts a `menu_availability_logs` row.

### **M3 — Customers, Mock WhatsApp OTP & Granular Consent**
- **Depends on:** M2.
- **Scope:** `customers` (per-cafe isolated), `customer_sessions`, `whatsapp_otp_challenges` (hashed OTP only), `MockWhatsAppAdapter` behind provider interface, unbundled `consent_logs`.
- **Runnable Acceptance Tests:**
  - Same phone verified at Cafe A and Cafe B creates **two independent `customers` rows**.
  - OTP challenge stores **hashed** OTP only; **zero raw OTP appears** in `whatsapp_otp_challenges`, `notification_outbox`, or captured Pino logs.
  - 6th wrong OTP attempt is blocked (`429`/attempt limit).
  - Ordering session cookie (`__Host-zip_customer`) fails with `401`/`403` on every `/staff/*` route.
  - Marketing consent defaults to `false`; recording/withdrawing consent appends immutable `consent_logs` rows.

### **M4 — Core Orders, State Machine, Idempotency & 60s Cafe Device ACK**
- **Depends on:** M3.
- **Scope:** Takeaway, Table QR (with automatic `table_sessions` + 60s auto-close ticker), Direct Delivery (mandatory `PENDING_ACCEPTANCE`), Counter walk-in (optional phone); server-side integer-paise pricing (Zod `.strict()` rejects client prices); BR-04 suspicious flag, BR-05 first-time/delivery acceptance, BR-06 blocking unpaid check, BR-07 pre-`PREPARING` cancel only, BR-08 `Idempotency-Key`, BR-19 offline pause, **no `QUEUED` status** (`PREPARING` = "Make now"), **60s `PENDING_ACK` → `EXPIRED` ticker**, device-scoped `{DEV2}-{DAILY_SEQ}` order numbers, immutable sale-time snapshots in `order_items`/`order_item_modifiers`.
- **Runnable Acceptance Tests:**
  - Client sending `totalPaise: 1` or `unitPricePaise: 0` fails `400 VALIDATION_ERROR` (Zod `.strict()`).
  - Two concurrent `POST /orders` calls with the **same `Idempotency-Key`** create **exactly 1 row** and return the same `orderId`.
  - Returning takeaway order (pay-at-pickup ON) starts in `PENDING_ACK`; after `POST /ack` it stamps `confirmedAt` and moves directly to **`PREPARING`** (never `QUEUED`).
  - Online order with **no device ACK for 60s** auto-transitions to **`EXPIRED`** (`CAFE_DEVICE_NO_ACK`).
  - First-time customer order & **all** delivery orders route to `PENDING_ACCEPTANCE` after ACK.
  - Customer can cancel in `PENDING_ACK`, `PENDING_ACCEPTANCE`, `NOT_YET`; cancelling once in **`PREPARING`** returns `409`.
  - `BARISTA_STAFF` attempting to cancel a **`READY`** order returns `403`; `MANAGER`/`OWNER` succeeds with reason + `audit_logs`.
  - Cafe with `online_status = 'OFFLINE'` rejects public checkout with `422 CAFE_OFFLINE`.
  - Changing menu item price after an order does **not** alter `order_items.unit_price_paise_snapshot`.
  - Table session auto-closes after settled grace window & idle timeout; concurrent active session on same table blocked by partial unique index.

### **M5 — Pre-Arrival Scheduling & Kitchen Live SSE Stream**
- **Depends on:** M4.
- **Scope:** `pre_arrival_details` (DB `CHECK` 5-minute window), durable 15s auto-promote ticker (`NOT_YET` → `PREPARING` using `FOR UPDATE SKIP LOCKED`), `"I've arrived"` button endpoint, Stage 1 **display-only** foreground `"Approaching"` ping (never changes `scheduled_prep_at`; clears distance/ping timestamp on completion!), kitchen SSE stream (`Last-Event-ID` catch-up) + snapshot endpoint + 15s device heartbeat driving online/offline pause.
- **Runnable Acceptance Tests:**
  - Arrival window of 4 min or 10 min fails DB `CHECK` constraint (`400`).
  - Pre-arrival order with `scheduled_prep_at <= now()` auto-promotes `NOT_YET` → `PREPARING` across simulated server restart.
  - `"I've arrived"` immediately promotes `NOT_YET` → `PREPARING` and sets `customer_arrived_at`.
  - Sending approaching location ping sets `isApproaching = true` while leaving **`scheduledPrepAt` unchanged**; transitioning order to `READY`/`COMPLETED` clears `approxDistanceMeters` & `lastLocationPingAt`.
  - Missing device heartbeats for `offline_heartbeat_timeout_sec` flips cafe `OFFLINE` and blocks online checkout.
  - Reconnecting SSE client with `Last-Event-ID` receives missed `order_status_events` without duplicates.

### **M6 — Payments, Split Payments, Waive, Refunds, 16-Char Invoices & Day-End Close**
- **Depends on:** M4.
- **Scope:** `payments` (Cash/UPI, split rows, **standalone order OR single `table_session` consolidated billing**, exact derived `payment_status` including `PARTIALLY_PAID`), **discounts policy** (per-role caps, mandatory reason, audit log, offline `DISCOUNT_LIMIT_EXCEEDED` flag), `refunds`, Manager/Owner `waive` & settle no-show, `GET /upi-qr`, `invoice_series` + `invoices` (XOR `order_id` / `table_session_id`, `{CAFE2}{DEV2}/{FY4}/{SEQ6}`, <= 16 chars, GSTIN-aware uniqueness), `day_end_closings` workflow (blocks close on unsynced bills or unacknowledged mismatches unless override reason provided; tracks unsettled sessions).
- **Runnable Acceptance Tests:**
  - Two table QR orders inside 1 `table_session` produce **exactly 1 consolidated invoice** and session-level split payments mirror `PAID`/`PARTIALLY_PAID` to both orders; counter/online orders still get 1 invoice each; DB XOR `CHECK` rejects setting both `order_id` and `table_session_id`.
  - Barista discount fails `403` when `max_staff_discount_bps = 0`; Manager > 15% or > ₹500 fails `403`; Owner discount requires non-empty `reason` and logs `audit_logs`.
  - Split payment: ₹100 Cash (`PAID`) on ₹220 order → `orders.payment_status = 'PARTIALLY_PAID'`; adding ₹120 UPI (`PAID`) → **`PAID`**.
  - Attempted ₹150 extra payment on ₹220 order (total ₹250) returns `409 OVERPAYMENT_NOT_ALLOWED`.
  - Customer with `COMPLETED` + `UNPAID` or `PARTIALLY_PAID` order is blocked (`409 UNSETTLED_UNPAID_ORDER`) from placing a new advance order until settled (`PAID`) or Manager-waived (`WAIVED`).
  - Pre-prep cancelled unpaid order becomes `VOIDED` and does **not** block future orders.
  - Sequence `999999` produces exactly **16 characters** (`A1D1/2627/999999`); duplicate `(gstin, invoice_number)` across two cafes sharing 1 GSTIN fails DB unique constraint.
  - `POST /day-end/:date/close` returns `409 DAY_END_BLOCKED` if unacknowledged mismatch exists and `overrideReason` is empty; succeeds when `overrideReason` provided + logs `audit_logs`.

### **M7 — Plain Test Screens (`HANDOFF.md` §15.7)**
- **Depends on:** M5, M6.
- **Scope:** Minimal, unstyled functional web screens (no branding/animations!) for: customer browse + mock OTP + takeaway/QR/pre-arrival/delivery checkout + tracking + `"I've arrived"`, kitchen queue (`Not yet` / **`Make now`** / one-tap **`Ready`**), and basic counter/payment/day-end screen.
- **Runnable Acceptance Tests (Manual End-to-End):**
  - Place a pre-arrival order on mobile browser → ACK fires automatically → appears under **`Not yet`** → tap `"I've arrived"` → moves to **`Make now`** → tap **`Ready`** → verify Cash/UPI → **`Completed`**.
  - Test on real Android Chrome and iPhone Safari browsers.

### **M7.5 — Fast Counter Billing, Browser Thermal Print, Table Grid & Cart**
- **Depends on:** M7.
- **Scope:** Atomic one-tap settle (`POST /staff/orders/:id/settle`, `POST /staff/table-sessions/:sessionId/settle` — records payment, issues bill on full settle, completes **only** if already `READY`, double-tap idempotent, UPI requires explicit confirmation, keeps split pay), **browser print 58mm/80mm receipts & KOT** (`POST /staff/.../print` + `/test/print` with `DUPLICATE` reprint marking + audit log, `"TEST BILL - NOT A TAX INVOICE"` until tax confirmed, XSS-safe escaping; direct ESC/POS stays in M9), **Table Grid view** (`GET /staff/tables/overview` showing `FREE`, `RUNNING`, `UNPAID`), **single multi-item cart with quantities & modifiers** (`Send to kitchen` or `Settle now`), one large next-action button per order, rare actions behind `More`, and separate `/test/setup` page.
- **Runnable Acceptance Tests:**
  - One-tap settle (`CASH`) pays + invoices in one transaction; `PREPARING` stays in kitchen queue, `READY` completes to `COMPLETED`.
  - `UPI` settle without `upiConfirmed: true` fails `400 UPI_CONFIRMATION_REQUIRED`.
  - Double-tap with same `Idempotency-Key` (including concurrent calls) creates 1 payment and 1 invoice; different key after full settle returns `409 ALREADY_SETTLED`.
  - Split settle records partial payment (`PARTIALLY_PAID`), keeps order in queue, and issues invoice on final payment.
  - First print returns `isDuplicate: false` and `"TEST BILL - NOT A TAX INVOICE"`; reprint returns `isDuplicate: true` (`DUPLICATE`) and logs `print.*_reprinted` in `audit_logs`.
  - Table grid classifies tables accurately as `FREE`, `RUNNING`, and `UNPAID` with strict cafe isolation.

### **M7.6 — Fast Table Service (Completed)**
- **Depends on:** M7.5.
- **Scope:** Table area grouping (`cafe_tables.area`), menu short codes & favourites (`menu_items.short_code` unique per cafe, `is_favourite`), incremental table KOT rounds (`POST /staff/tables/:tableId/orders`, `POST /staff/table-sessions/:sessionId/print-kot` printing **only new unprinted items** via `order_items.kot_printed_at`), pre-bill item removal/reduction (`POST /staff/orders/:orderId/items/:orderItemId/adjust` with `order.item_void` permission, mandatory reason, immutable `removed_quantity`, recalculated tax/totals, `audit_logs`, and kitchen SSE event), table lifecycle **`Free` → `Running` → `Bill printed` → `Paid`** (`table_sessions.bill_printed_at`, print bill before settling, cash received + live change calculation), move running bill to another free table (`POST /staff/table-sessions/:sessionId/move`, deadlock-free UUID lock order, occupied/cross-cafe guards), one billing workspace (Floor by area / Order with categories, favourites, search, short codes, `2*CODE` & keyboard shortcuts / sticky running bill with state-driven actions only), and remaining-balance fix on part-paid standalone orders (`paidPaise`, `waivedPaise`, `remainingPaise` + `expectedRemainingPaise`).
- **Runnable Acceptance Tests:**
  - `cafe_tables.area`, uppercase case-insensitive unique `short_code` (`409 DUPLICATE_SHORT_CODE`), and `is_favourite` appear in published menu & table overview.
  - Opening a table and adding rounds 1 & 2 reuses the same running `table_session`; each `print-kot` prints **only new items** (`409 NO_NEW_ITEMS_FOR_KOT` when nothing new exists).
  - Pre-bill item reduction/removal denies `BARISTA_STAFF` (`403`), lets `MANAGER`/`OWNER` adjust with reason, updates totals & taxes using `activeQuantity`, logs `order.item_adjusted` & emits `ITEM_ADJUSTED` kitchen event, and is blocked (`409`) once invoiced.
  - Table state progresses cleanly: `FREE` → `RUNNING` → `BILL_PRINTED` (without paying) → `PAID` → `FREE` (after `Clear Table`).
  - Moving a running bill updates `table_sessions` + `orders`, emits `MOVED_TABLE` kitchen event, writes `audit_logs`, rejects occupied (`409`) & cross-cafe (`404`) targets.
  - Part-paid standalone orders expose `paidPaise`/`waivedPaise`/`remainingPaise` on staff orders; Cash/UPI buttons display remaining balance and stale `expectedRemainingPaise` returns `409 BILL_CHANGED`.

### **M8 — Offline Counter Billing, PIN Unlock & Sync Reconciliation**
- **Depends on:** M6, M7.
- **Scope:** Device offline PIN enrollment + `sync-auth` revocation + clock-tamper guard; PWA IndexedDB menu snapshot + outbox + per-device monotonic invoice series + `navigator.storage.persist()` + unsynced count badge + logout/`beforeunload` warnings; `POST /staff/offline-sync/bills` (idempotent, **never rejects unknown menu version**, creates `price_mismatch_flags`), Manager mismatch acknowledgement.
- **Runnable Acceptance Tests:**
  - Disconnect network on POS: unlock with cached staff PIN; 5/10/15 wrong PINs trigger escalating lockout; winding device clock backward >5 min forces online login.
  - Create 3 counter bills offline across two simulated devices (`D1`, `D2`): zero collisions on `order_number` (`D1-001` vs `D2-001`) or `invoice_number` (`A1D1/...` vs `A1D2/...`).
  - Upload same offline batch twice → `billsDeduped = 3`, zero duplicate orders or invoices.
  - Upload offline bill with `clientMenuVersionId = null` → bill **saved (`200`)** and flagged `UNKNOWN_MENU_VERSION`.
  - Revoking a staff member online while offline bills exist → reconnect removes PIN verifier AND flags offline bill `created_by_revoked_staff = true`.

### **M9 — Swappable Printing Adapters & First Hardware Certification**
- **Depends on:** M8.
- **Scope:** `PrinterAdapter` interface + `MockPrinterAdapter` + `BrowserPrintFallback`, then **P0** (Windows + LAN `TCP:9100` & USB bridge) and **P1** (Android + LAN/Bluetooth bridge). Populate tested-hardware list in `SYSTEM_ARCHITECTURE.md` §8.3.
- **Runnable Acceptance Tests:**
  - Unit tests assert exact ESC/POS ticket layout (58mm & 80mm) via `MockPrinterAdapter`.
  - Physical hardware smoke test (silent KOT, silent receipt, disconnect/reconnect, paper-jam error + Reprint) required before flipping `printers.support_status` from `UNTESTED_FALLBACK` to `CERTIFIED`.

### **M10 — Feedback (<15s), DPDP Erasure Sweep & Core Stage 1 Reports**
- **Depends on:** M8.
- **Scope:** `POST /public/feedback`, receipt QR retroactive link (48h), full `data_erasure_requests` execution covering **every phone storage location** (`SECURITY.md` §5.2), Owner-only manual consented WhatsApp offer list (`BR-13`), Stage 1 reports (day-end/sales, top items, peak hours, unidentified order share, `Regular → New → Returning` segments with 60-min visit grouping & minimum data gates).
- **Runnable Acceptance Tests:**
  - Completing erasure for a customer leaves **zero occurrences** of their phone number in `customers`, `whatsapp_otp_challenges`, `notification_outbox`, `orders`, `feedback`, and `audit_logs`, while GST `invoices` totals remain 100% unchanged.
  - Segment unit test: customer with 4 visits inside first 10 days = **`Regular`**; 1–3 visits starting in period = **`New`**; returning past customer = **`Returning`**; two orders 45 min apart = **1 visit**, 90 min apart = **2 visits**.
  - Unconsented customer (`MARKETING_OPT_IN = false` or withdrawn) **never** appears in `/staff/customers/consented-offers`.

### **M11 — Hardening, Real WhatsApp Selection & First Cafe Trial Readiness**
- **Depends on:** M9, M10.
- **Scope:** Replace `MockWhatsAppAdapter` once real provider chosen & approved; CA confirms GST rules & 16-char invoice format (`OQ-06`); legal review of DPDP notices/contracts; hosting provisioned (HTTPS + daily encrypted backups + **tested restore drill**); real-cafe dry run (2–3 days parallel).
- **Runnable Acceptance Tests:**
  - Restore a fresh staging DB from production backup and verify order/invoice/audit checksums match.
  - Live WhatsApp OTP delivery test + failure fallback test (pointing customer to counter).
  - Full security checklist walk-through in [SECURITY.md](SECURITY.md).

---

## 3. Post-Stage 1 Horizon *(Stages 2–4 — See [FEATURE_PARITY.md](FEATURE_PARITY.md))*
- **Stage 2:** Multi-station KDS, token display TV, captain ordering, inventory/recipes/auto-deduction/POs/suppliers, CRM tags, loyalty & virtual wallet *(pending RBI PPI legal check)*, SMS/WhatsApp marketing *(DLT/Meta gated)*, payment gateway & soundbox integrations, full Customer Insights infographic dashboard.
- **Stage 3:** Reservations, waiter calling, kiosk, branded cafe website expansion, central kitchen, multi-outlet Head Office, Tally/accounting sync, e-invoice/e-way bills, GSTR exports, CSV order reconciliation, dynamic reports, payroll/attendance, task checklists, AI suggestions (zero PII to LLMs).
- **Stage 4 (partner-approval gated):** Swiggy, Zomato, ONDC, dining reservation platforms, courier/fleet partners.
