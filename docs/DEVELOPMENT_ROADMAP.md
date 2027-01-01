# .ZIP — Development Roadmap (Complete Cafe Solution)

> **Status (2026-12-31):** **M0–M7.6 + manual-testing fixes (`add90c6`) are built and passing 107 tests (18 files).** Phases **(a)–(d)**, **M10**, and **Stages 2–4** below are **planned (not built yet)**.
> **Order rule:** Small milestones in strict **dependency order**, aligned with [HANDOFF.md](HANDOFF.md) §15 & §16 (**2026-12-31 founder decision: complete cafe solution — nothing removed or downgraded**).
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
    M75 --> M76["M7.6: Fast Table Service (Built)"]
    M76 --> M77["Phase (a) — M7.7: Card Payment & Method Split"]
    M77 --> M78["Phase (a) — M7.8: Owner Dashboard & Monthly Report"]
    M78 --> M79["Phase (b) — M7.9: Expenses & Vendor Bills"]
    M79 --> M8["Phase (c) — M8: Offline Sync & PIN Unlock"]
    M8 --> M9["Phase (c) — M9: Printing Adapters & Cert"]
    M9 --> M11["Phase (c) — M11: GST, Hosting & Real WhatsApp ('Hi' Bot)"]
    M11 --> M12["Phase (d) — M12: Live Stock & Low-Stock Alerts"]
    M12 --> M13["Phase (d) — M13: Staff Attendance, Shifts & Salary"]
    M13 --> M14["Phase (d) — M14: Cashier & Kitchen Logins"]
    M14 --> M10["M10: Feedback, Erasure & Customer Insights Base"]
    M10 --> POST["Waiter Phone Ordering + Stages 2–4 Full Parity"]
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

### **M7.6 — Fast Table Service (Built + Manual Fixes `add90c6`)**
- **Depends on:** M7.5.
- **Scope:** Table area grouping (`cafe_tables.area`), menu short codes & favourites (`menu_items.short_code` unique per cafe, `is_favourite`), incremental table KOT rounds (`POST /staff/tables/:tableId/orders` using **`DINE_IN`** channel while `TABLE_QR` stays customer-only, `POST /staff/table-sessions/:sessionId/print-kot` printing **only new unprinted items** via `order_items.kot_printed_at`, plus `reprint-last-kot` marked `DUPLICATE`), pre-bill item removal/reduction (`POST /staff/orders/:orderId/items/:orderItemId/adjust` with `order.item_void` permission, mandatory reason, immutable `removed_quantity`, recalculated tax/totals, `audit_logs`, and kitchen SSE event; active qty shown across kitchen/customer/staff views with `CANCELLED` marker), table lifecycle **`Free` → `Running` → `Bill printed` → `Paid`** (`table_sessions.bill_printed_at`, cleared whenever staff or customer QR items join a bill), move running bill to another free table (`POST /staff/table-sessions/:sessionId/move`), physical-only staff devices (`WB` blocked for staff orders, allowed for customer web orders), single-row billing header (`Tables` / `Orders (n)` / `Menu`), Tables home → 3-column Order screen, native `<dialog>` prompts, `401` session-expiry handling, plain wording, kitchen auto-heartbeat (`Online`/`Offline`), and remaining-balance fix on part-paid standalone orders.
- **Runnable Acceptance Tests:**
  - `cafe_tables.area`, uppercase case-insensitive unique `short_code` (`409 DUPLICATE_SHORT_CODE`), and `is_favourite` appear in published menu & table overview.
  - Opening a table and adding rounds 1 & 2 reuses the same running `table_session`; each `print-kot` prints **only new items** (`409 NO_NEW_ITEMS_FOR_KOT` when nothing new exists); `reprint-last-kot` reprints only the latest batch marked `DUPLICATE`.
  - Pre-bill item reduction/removal denies `BARISTA_STAFF` (`403`), lets `MANAGER`/`OWNER` adjust with reason, updates totals & taxes using `activeQuantity`, logs `order.item_adjusted` & emits `ITEM_ADJUSTED` kitchen event, and is blocked (`409`) once invoiced.
  - Table state progresses cleanly: `FREE` → `RUNNING` → `BILL_PRINTED` (without paying) → `PAID` → `FREE` (after `Clear Table`).
  - Moving a running bill updates `table_sessions` + `orders`, emits `MOVED_TABLE` kitchen event, writes `audit_logs`, rejects occupied (`409`) & cross-cafe (`404`) targets.
  - Part-paid standalone orders expose `paidPaise`/`waivedPaise`/`remainingPaise` on staff orders; Cash/UPI buttons display remaining balance and stale `expectedRemainingPaise` returns `409 BILL_CHANGED`.
  - Manual-testing regression suite (`tests/m76.manual-fixes.test.ts`): staff table orders store `DINE_IN`, customer QR orders store `TABLE_QR`, virtual `WB` device rejected for staff orders (`400 VIRTUAL_DEVICE_NOT_ALLOWED` / `422 NO_PHYSICAL_DEVICE`).

---

## 2B. Founder Sequence — Phases (a) to (d) *(2026-12-31 — Planned, NOT Built Yet)*

### **Phase (a) — Card Payment, Owner Dashboard & Sales Report**

#### **M7.7 — Card Payments & Day-End Method Split *(Built — `185518e`)***
- **Depends on:** M7.6.
- **Scope:** Added **`CARD`** to `PaymentMethod` enum (`0009_add_card_payment`: manual recording only with `"Card payment approved"` checkbox; **no card details requested, accepted, or stored**; automatic EDC/gateway integration remains Stage 2). Updated `settle`, `payments`, split payments, refunds, receipts, order views, and `day_end_closings` (`expected_card_paise`) to track and split totals cleanly across **`Cash`**, **`UPI`**, and **`Card`**.
- **Runnable Acceptance Tests:**
  - `tests/m77.card-payment.test.ts`: confirms `400 CARD_CONFIRMATION_REQUIRED` without `cardConfirmed: true`, rejects card detail fields (`400`), tests full `CARD` settle (idempotent), table session split `CASH` + `UPI` + `CARD` (overpayment `409`), `CARD` refund & cap, receipts/order views, day-end `Cash` / `UPI` / `Card` split (`expectedCashPaise` excludes `CARD`), and cross-cafe isolation (`404`).

#### **M7.8 — Owner Dashboard & Monthly Report *(Built — Expenses & Profit `"Not added yet"` until M7.9)***
- **Depends on:** M7.7 *(expenses & profit populated after Phase (b) M7.9)*.
- **Scope:** Owner/Manager-only APIs (`GET /api/v1/staff/reports/dashboard`, `GET /api/v1/staff/reports/monthly`) and mobile-friendly `/test/dashboard` page (strict CSP, `textContent` only, pure SVG bar charts — no chart libraries). Shows Today (sales, bills, average bill, tax, refunds, waived, Cash/UPI/Card split, 24h hourly sales chart, top items) and Monthly Report (month selector, daily sales chart, payment split, order-type split, best sellers). Uses cafe's `timezone` & `business_date`, exact `"Sales"` definition in [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md) §8.1 matching Day-End to the paise, and shows **`"Not added yet"`** for expenses and profit (never `Rs 0`).
- **Runnable Acceptance Tests:**
  - `tests/m78.dashboard-reports.test.ts`: verifies Owner/Manager allowed & `BARISTA_STAFF` denied (`403`, even with override), dashboard & monthly totals match Day-End verbatim across split (`CASH`+`UPI`+`CARD`), discount, refund, waived, cancelled & unpaid cases, `sum(salesByHour) === salesPaise`, `sum(salesByDay) === month.salesPaise`, `sum(byOrderType) === month.salesPaise`, expenses/profit return `"Not added yet"` (`amountPaise: null`), and strict cross-cafe isolation.

### **Phase (b) — Expenses & Vendor Bills**

#### **M7.9 — Expenses with Categories & Vendor Bills *(Built — `0010_expenses_and_vendors`)***
- **Depends on:** M7.8.
- **Scope:** `expense_categories` (`Rent`, `Utilities`, `Raw materials`, `Salary`, `Other`, plus custom), `expenses` (`CASH`/`UPI`/`CARD`/`BANK`, `from_cash_drawer`), `vendors`, `vendor_bills` (counted **once** on `bill_date`), `vendor_bill_payments` (part payments, pending balance, **never** double-counted as expenses), no hard deletes (cancel with mandatory reason + `audit_logs`), `day_end_closings.drawer_cash_out_paise` reducing Day-End `expectedCashPaise`, phone-friendly `/test/expenses` page, and Dashboard/Monthly **`Expenses by category`** + **`Estimated profit = sales - tax - refunds - waived - expenses`** (`"Not added yet"` when no expenses recorded).
- **Runnable Acceptance Tests:**
  - `tests/m79.expenses-vendors.test.ts`: verifies default + custom categories, totals, vendor bill part payments & overpayment block (`409`), **zero double-counting** when paying a vendor bill, drawer cash-out reducing Day-End `expectedCashPaise`, cancel with reason (no hard delete, blocks bill cancel while active payments exist), closed day-end immutability, `Estimated profit` formula vs `"Not added yet"`, Owner/Manager-only RBAC (even with `expenses.manage` override on `BARISTA_STAFF`), and cross-cafe isolation (`404`).

### **Phase (c) — Offline Billing, Printing, GST, Hosting & Real WhatsApp**

#### **M8 — Offline Counter & Dine-In Billing, Kitchen Tickets, Sync & PIN Unlock *(2027-01-02 Plan)***
- **Depends on:** M6, M7.9.
- **Founder Decisions (2027-01-02):**
  1. **Dine-in tables work offline on the same billing device** (new tables, already-open tables, rounds, KOTs, bill, payment) as its own testable step (**`M8.5b`**).
  2. **Offline payments:** Cash, **UPI with `"money arrived"` tick**, and **Card with `"Card payment approved"` tick** (zero card details stored).
  3. **Offline PIN:** **6 digits**, **72-hour window**, **15-minute idle lock**. Local lockouts cannot stop someone with direct access to browser dev tools/storage (documented honestly). **An offline PIN must NEVER grant online access.**
  4. **No customer phone numbers offline** (walk-in phone capture disabled while offline).
  5. **Offline discounts require an Owner or Manager PIN** (only `OWNER`/`MANAGER` verifiers can authorize discounts offline).
  6. **Kitchen on another device uses printed tickets** (USB or local cafe LAN/Wi-Fi printer) during an internet outage.
  7. **Closed day-ends are never rewritten; late bills are flagged** for Owner/Manager review on their original `business_date`.
  8. **Manual offline tests must stop the local server** (do **not** turn off Wi-Fi).
- **Sub-steps (each testable by a non-technical person):**
  - **M8.1 — Staff Offline PIN Setup, Lock Reset & Device `sync-auth` *(Current Step)*:** `POST /staff/me/offline-pin` (strictly 6 digits, Argon2id server hash + salted PBKDF2-SHA256 browser verifier, never grants online login), `POST /staff/memberships/:userId/reset-pin-lock`, `POST /staff/devices/:deviceId/sync-auth` (purges revoked staff, updates roles/permissions/`pin_version`, returns `offlineAuthExpiresAt`, blocks revoked devices), plus minimal Setup UI to set your own 6-digit PIN, sync auth, and reset locks.
  - **M8.2 — Offline Sync & Mismatch Review (Backend):** `POST /staff/offline-sync/bills` (idempotent batch & bill keys, never rejects unknown/null `menu_version_id`, saves `UNKNOWN_MENU_VERSION` / price mismatches / `created_by_revoked_staff` / `LATE_AFTER_DAY_END_CLOSE` flags), `GET /staff/offline-sync/mismatches`, `POST /staff/offline-sync/mismatches/:id/acknowledge`, and `generateNextOrderNumber` collision guard (`max + 1` per device prefix).
  - **M8.3 — Offline App Shell & Local Storage Safety (PWA + IndexedDB):** Service Worker caching Billing/Print shell (strict CSP), IndexedDB stores (menu snapshot, PIN verifiers, device counters, outbox, monotonic clock), `navigator.storage.persist()` with amber warning if denied, Online/Offline pill, unsynced bill count & age badge, hard logout/`beforeunload` warnings.
  - **M8.4 — Offline 6-Digit PIN Lock Screen & Idle Lock:** Number-pad PIN `<dialog>` (offline & after 15 min idle), 5/10/15 wrong-PIN lockout, 72h expiry, clock-rewind guard (>5 min backward forces online login), and Owner/Manager PIN prompt for offline discounts.
  - **M8.5a — Offline Counter/Takeaway Billing, Printing & Auto-Sync:** Counter/Takeaway bills in IndexedDB using `D1-001` & `A1D1/2627/000001`, Cash / UPI (tick) / Card (tick), zero phone capture offline, local receipt/KOT print from IndexedDB, auto `sync-auth` + idempotent upload when server returns. *Manual test: stop the local server, create 2 bills & print, restart the local server, confirm auto-sync with zero duplicates.*
  - **M8.5b — Offline Dine-In Tables on the Same Billing Device:** New tables opened offline, tables **already open** when the server stopped, adding rounds, printing KOT (only new items), printing bill, and settling (Cash / UPI tick / Card tick). **Duplicate-free sync:** client-generated UUID `clientTableSessionId`, per-round `order.idempotency_key` + `D1-001`, per-payment `payment.idempotency_key` + `A1D1/...` invoice. **Conflict handling (if another device or customer QR order changed that table):** never drop either side's orders or collected money — if the server session already received other orders or was already invoiced/closed, preserve the offline device's rounds and printed bill/invoice intact as its own reconciled record (or merge cleanly only when uninvoiced with zero conflicts) and create a **`TABLE_CONFLICT`** review flag for Manager/Owner acknowledgement before Day-End close. *Manual test: open T1 with 1 round while server is up, stop local server, add round 2 & open T2 offline, pay both, restart local server (after optionally placing a QR order on T1), verify zero duplicates and clear conflict flag if T1 changed.*
  - **M8.6 — Mismatch & Late-Bill Review Screen (Owner & Manager):** Phone-friendly review view listing price mismatches, `UNKNOWN_MENU_VERSION`, `created_by_revoked_staff`, `TABLE_CONFLICT`, and late bills after closed Day-End, with mandatory-note Acknowledge action.
- **Runnable Acceptance Tests (across M8.1–M8.6):**
  - M8.1: 6-digit PIN validation (rejects 4/5/7 digits & letters), Argon2id stored in DB (never raw PIN), offline PIN never grants online login/session, `sync-auth` excludes deactivated/revoked/locked/non-enabled staff and updates `pin_version` & `offlineAuthExpiresAt`, Owner/Manager can reset lock (`403` for `BARISTA_STAFF`), cross-cafe `404`, revoked device rejected.
  - M8.2–M8.6: Concurrent offline sync dedup (`billsDeduped`), `clientMenuVersionId = null` → saved + `UNKNOWN_MENU_VERSION`, `TABLE_CONFLICT` preserved without data loss, late bill after closed Day-End never rewrites closed snapshot, escalating 5/10/15 lockout & clock-tamper guard.

#### **M9 — Swappable Printing Adapters & First Hardware Certification *(Planned)***
- **Depends on:** M8.
- **Scope:** `PrinterAdapter` interface + `MockPrinterAdapter` + `BrowserPrintFallback`, then **P0** (Windows + LAN `TCP:9100` & USB bridge) and **P1** (Android + LAN/Bluetooth bridge). Populate tested-hardware list in `SYSTEM_ARCHITECTURE.md` §8.3.
- **Runnable Acceptance Tests:**
  - Unit tests assert exact ESC/POS ticket layout (58mm & 80mm) via `MockPrinterAdapter`.
  - Physical hardware smoke test (silent KOT, silent receipt, disconnect/reconnect, paper-jam error + Reprint) required before flipping `printers.support_status` from `UNTESTED_FALLBACK` to `CERTIFIED`.

#### **M11 — GST Confirmation, Hosting, Hardening & Real WhatsApp (`"Hi"` Menu Link) *(Planned)***
- **Depends on:** M9.
- **Scope:** CA confirms GST rules & 16-char invoice format (`OQ-06`); legal review of DPDP notices/contracts; production hosting provisioned (HTTPS + daily encrypted backups + **tested restore drill**); replace `MockWhatsAppAdapter` once real Meta BSP is approved & selected, including **customer-initiated WhatsApp `"Hi"` → instant mobile-web menu link reply** (complementing physical **table QR** codes); real-cafe dry run (2–3 days parallel).
- **Runnable Acceptance Tests:**
  - Restore a fresh staging DB from production backup and verify order/invoice/audit checksums match.
  - Live WhatsApp OTP delivery + `"Hi"` auto-reply menu link test + failure fallback test (pointing customer to counter).
  - Full security checklist walk-through in [SECURITY.md](SECURITY.md).

### **Phase (d) — Live Stock, Staff HR & Extra Logins**

#### **M12 — Live Stock with Low-Stock Warnings *(Planned)***
- **Depends on:** M11 *(or M7.9 for backend foundation)*.
- **Scope:** `stock_items` / ingredients (unit, current quantity, low-stock threshold, last updated), manual stock-in/out/wastage adjustments (audit logged), optional item-to-ingredient mapping foundation, and live **low-stock warning** list on Owner Dashboard & Setup *(full multi-stage recipes, auto-deduction, POs & marketplace vendor comparison follow in Stage 2–3)*.
- **Runnable Acceptance Tests:**
  - Stock adjustment changes live quantity atomically with audit log; dropping at or below threshold triggers low-stock warning immediately.
  - Restocking above threshold clears warning; cross-cafe stock access returns `404`.

#### **M13 — Staff Attendance, Shifts & Salary *(Planned)***
- **Depends on:** M12.
- **Scope:** Shift definitions, daily staff check-in/check-out attendance log, leave/absent tracking, monthly salary/wage calculation (fixed monthly or daily/shift rate, advances/deductions, net payable, paid/pending status), Owner/Manager access only *(biometric hardware & statutory PF/ESIC/PT filings remain Stage 3)*.
- **Runnable Acceptance Tests:**
  - Marking attendance computes total present/absent/half-day counts for a month and calculates net salary accurately in integer paise.
  - Staff/Cashier/Kitchen roles cannot view other employees' salary data (`403`).

#### **M14 — Separate Additive Logins for Cashier & Kitchen *(Planned)***
- **Depends on:** M13.
- **Scope:** Add **`CASHIER`** and **`KITCHEN`** to `StaffRole` enum alongside existing **`OWNER`**, **`MANAGER`**, and **`BARISTA_STAFF`** *(zero breaking changes — existing roles keep working identically)*. Scoped RBAC permissions: Cashier handles billing/payments/orders without P&L/expenses/vendor/salary/settings access; Kitchen handles live queue/Ready/auto-heartbeat without payments/billing/discounts/reports/staff access.
- **Runnable Acceptance Tests:**
  - Existing `OWNER`, `MANAGER`, and `BARISTA_STAFF` accounts continue logging in and passing all prior RBAC tests unchanged.
  - `CASHIER` can create bills and record Cash/UPI/Card payments but gets `403` on expenses, vendor bills, Owner Dashboard, salary, and UPI settings.
  - `KITCHEN` can view queue, mark `Ready`, and send device heartbeat but gets `403` on payments, invoices, discounts, waives, expenses, and reports.

---

## 3. Then the Rest of the Plan *(Nothing Dropped or Downgraded)*

### **M10 — Feedback (<15s), DPDP Erasure Sweep & Core Customer Insights *(Planned)***
- **Depends on:** M8 *(runs after Phase (d) or alongside post-trial polish)*.
- **Scope:** `POST /public/feedback`, receipt QR retroactive link (48h), full `data_erasure_requests` execution covering **every phone storage location** (`SECURITY.md` §5.2), Owner-only manual consented WhatsApp offer list (`BR-13`), core customer insights reports (unidentified order share, peak hours, `Regular → New → Returning` segments with 60-min visit grouping & minimum data gates).
- **Runnable Acceptance Tests:**
  - Completing erasure for a customer leaves **zero occurrences** of their phone number in `customers`, `whatsapp_otp_challenges`, `notification_outbox`, `orders`, `feedback`, and `audit_logs`, while GST `invoices` totals remain 100% unchanged.
  - Segment unit test: customer with 4 visits inside first 10 days = **`Regular`**; 1–3 visits starting in period = **`New`**; returning past customer = **`Returning`**; two orders 45 min apart = **1 visit**, 90 min apart = **2 visits**.
  - Unconsented customer (`MARKETING_OPT_IN = false` or withdrawn) **never** appears in `/staff/customers/consented-offers`.

### **Stages 2–4 — Full Petpooja Parity & Differentiators *(See [FEATURE_PARITY.md](FEATURE_PARITY.md))***
- **Stage 2:** **Waiter phone ordering** (table-side ordering straight to the kitchen screen), multi-station KDS, token display TV, full recipes/multi-stage prep/auto-deduction/POs/supplier logs, CRM tags, loyalty & virtual wallet *(pending RBI PPI legal check)*, SMS/WhatsApp marketing *(DLT/Meta gated)*, integrated payment gateway/EDC & UPI Soundbox integrations, **full Customer Insights infographic dashboard**.
- **Stage 3:** Reservations, waiter calling, kiosk, branded cafe website expansion, central kitchen, multi-outlet Head Office, Tally/Zoho accounting sync, e-invoice/e-way bills, GSTR exports, CSV order reconciliation, dynamic reports, biometric payroll/PF/ESIC/PT compliance, task/SOP checklists, AI suggestions (zero PII to LLMs).
- **Stage 4 (partner-approval gated):** Swiggy, Zomato, ONDC, dining reservation platforms, courier/fleet partners.
