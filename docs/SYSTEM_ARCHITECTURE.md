# .ZIP — System Architecture

> **Status:** Planning baseline (documentation only; **no Prisma files or code yet**).
> **Product scope:** `.ZIP` is a multi-cafe platform for **any independent cafe** in India. One Bite is only the demo and first trial site. All hardware choices, tax/GST settings, payment rules, operating hours, invoice series prefixes, and operational thresholds are **per-cafe or per-device settings**.
> **Source of truth:** [HANDOFF.md](HANDOFF.md) · [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md) · [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) · [FEATURE_PARITY.md](FEATURE_PARITY.md) · [CUSTOMER_INSIGHTS.md](CUSTOMER_INSIGHTS.md)
> **Rule:** Every package, external service, and unverified claim is explicitly justified or marked **Unverified**.

---

## 1. Architectural Style: Modular Monolith

`.ZIP` will be built as a **single deployable modular monolith** (Node.js 22+, TypeScript, **Fastify**, PostgreSQL, Prisma ORM, REST APIs, Zod) rather than microservices.

### Why a modular monolith fits a 2-person startup
- **Atomic correctness:** Creating an order, validating prices, enforcing idempotency, writing audit logs, and checking BR-06 unpaid balances happen inside **one PostgreSQL transaction** — no distributed sagas or eventual-consistency bugs.
- **Low operational burden:** One API service + one PostgreSQL database + one in-process scheduled worker loop keeps deployment, debugging, and backups manageable for two founders.
- **Clean extraction seams:** Each domain lives in `src/modules/<name>` with clear exported service interfaces and no cross-module direct table writes. Any module needing independent scaling later can be extracted cleanly.

---

## 2. Module Boundaries & Dependency Direction

No circular dependencies are allowed. Modules talk only through exported **service interfaces**, never by importing another module's internal Prisma queries.

```mermaid
flowchart TD
    shared["shared (config, errors, logger, clock, idempotency, db)"]
    auth["auth (staff sessions, offline PIN verifiers, customer WA sessions, RBAC)"]
    audit["audit (immutable audit logs)"]
    cafes["cafes (profile, hours, settings, devices, printers, tables, online state)"]
    menu["menu (categories, items, modifiers, availability, menu versions)"]
    customers["customers (profiles, consent log, erasure/anonymization)"]
    whatsapp["whatsapp (adapter interface — mock adapter in Stage 1 until provider chosen)"]
    orders["orders (cart pricing, state machine, 60s device ACK, visits)"]
    prearrival["pre-arrival (5-min window, scheduler, approaching indicator, I've arrived)"]
    kitchen["kitchen (Not yet / Make now / Ready queue, SSE stream, heartbeat)"]
    payments["payments (Cash/UPI manual verify, settle/waive, refunds, invoice series)"]
    offline["offline-sync (batch replay, dedup, price/version mismatch flags)"]
    feedback["feedback (<15s ratings, tags, PII scrub)"]
    analytics["analytics (facts, segments Regular->New->Returning, reports)"]
    insights["insights (patterns, Stage 3 AI suggestions w/ evidence)"]

    auth --> shared
    audit --> shared
    whatsapp --> shared
    cafes --> auth
    cafes --> audit
    menu --> cafes
    menu --> audit
    customers --> auth
    customers --> audit
    customers --> whatsapp
    orders --> cafes
    orders --> menu
    orders --> customers
    orders --> audit
    prearrival --> orders
    kitchen --> orders
    kitchen --> cafes
    payments --> orders
    payments --> cafes
    payments --> audit
    offline --> orders
    offline --> menu
    offline --> payments
    offline --> audit
    feedback --> orders
    feedback --> customers
    analytics --> orders
    analytics --> payments
    analytics --> feedback
    analytics --> menu
    insights --> analytics
```

### Proposed Backend Folder Layout *(future — not created yet)*
```text
src/
  server.ts              # Fastify bootstrap, graceful shutdown, in-process scheduler
  app.ts                 # Plugins (CORS, cookies, security headers, error handler)
  shared/                # env validation, Prisma client, logger, error types, tenant context
  modules/
    auth/
    audit/
    cafes/               # includes devices & printer config
    menu/
    customers/
    orders/
    pre-arrival/
    kitchen/
    payments/            # includes invoice_series & invoices
    offline-sync/
    feedback/
    whatsapp/            # adapter interface + mock adapter (real provider later)
    analytics/
    insights/
```

---

## 3. Multi-Cafe Data Isolation

Every business record is isolated per cafe from day one — never tailored to a single demo cafe.

1. **Shared database, `cafe_id` column + composite FKs:** Every tenant-scoped table carries `cafe_id`. All tenant-to-tenant foreign keys are **composite `(cafe_id, target_id)`** referencing `UNIQUE (cafe_id, id)` on the target table — making PostgreSQL **physically reject** cross-cafe links even if application code has a bug. See [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md).
2. **Server-derived tenant context (never trust client `cafe_id`):**
   - **Staff requests:** `cafe_id` comes strictly from the verified staff session + active membership check.
   - **Public browsing:** Resolved from the cafe's URL slug / signed QR token (`GET /public/:cafeSlug/menu`). Never exposes internal IDs or customer PII.
   - **Customer ordering/tracking:** Scoped strictly to `(cafe_id, customer_id)` bound inside the verified customer session cookie (or signed order-tracking token).
3. **Scoped data-access helper:** Repository methods require an explicit `TenantContext { cafeId, actor }` parameter so `where: { cafeId }` cannot be forgotten.
4. **Automated isolation tests:** Every backend milestone includes Vitest integration tests verifying Cafe A's staff/customers receive `403`/`404` against Cafe B's IDs.
5. **Future defense-in-depth (Stage 3+):** PostgreSQL **Row-Level Security (RLS)** can be layered underneath without changing API contracts. Deferred in Stage 1 to avoid unnecessary Prisma pooling complexity.

---

## 4. Staff & Customer Authentication

### 4.1 Online Auth Surfaces
Staff and customers use **separate authentication surfaces and cookie names** so a customer session can never access staff routes.

| Aspect | Staff (`Barista/Staff`, `Manager`, `Owner`) | Customers (`Customer`) |
|---|---|---|
| **Browsing** | N/A | **No login required** for menu, prices, availability (D-03). |
| **Login / Verification** | Email/phone + strong password (hashed with **Argon2id**). | **WhatsApp verification code (OTP)** when placing a self-service order (D-03). Rate-limited per phone + IP. *(Uses mock adapter until provider is selected.)* |
| **Session Mechanism** | Opaque random token (256-bit) stored **hashed** in PostgreSQL `staff_sessions`. Delivered via `HttpOnly`, `Secure`, `SameSite=Lax` cookie. | Separate opaque session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`) bound to `(cafe_id, customer_id)` — plus signed opaque token links for order tracking & <15-sec feedback. |
| **CSRF Protection** | `SameSite=Lax` + Origin header check on state-changing requests (double-submit token if frontend uses a separate subdomain). | Same protections on state-changing customer POST/PATCH requests. |
| **Revocation** | Instant server-side delete on logout, role change, or staff termination. | Expiry-based (configurable default: 7 days on personal device; revocable on phone change/erasure). |
| **Authorization** | RBAC checked on every route via explicit permission map + `cafe_id` scope. | Strictly `order.customer_id === session.customer_id && order.cafe_id === session.cafe_id` (BR-10). |

> **Rule:** Never store raw OTPs, PINs, passwords, or session tokens in any database or browser storage. Always store cryptographic hashes.

### 4.2 Offline Staff Sign-In (PIN Unlock on Registered Billing Devices)

When internet drops on a cafe's billing device, staff must still be able to switch users or unlock the POS **without** an online password check.

1. **Prerequisite (online enrollment):** Only a **previously registered device** (`devices.id`) where an **Owner/Manager signed in online** and synced authorized staff verifiers can use offline PIN unlock. A brand-new or logged-out browser **cannot** unlock offline.
2. **Per-staff PIN (6 digits — founder decision 2027-01-02):**
   - Set by each staff member online (`POST /staff/me/offline-pin`); validated strictly as **`^\d{6}$`** (6 numeric digits).
   - Stored server-side as an **Argon2id hash** (`offline_pin_hash`) with a `pin_version` counter, plus a **salted PBKDF2-SHA256 browser verifier** (`offline_pin_salt` + `offline_pin_verifier_hash`) synced only to registered devices so offline unlock requires no WASM download.
   - **An offline PIN MUST NEVER grant online access** — no online login endpoint accepts a PIN. All online API calls still require a password-authenticated `__Host-zip_staff` session cookie.
   - Only staff with active `cafe_memberships` for **that specific cafe** and `offline_pin_enabled = true` are synced to that device.
3. **What is stored locally (IndexedDB — strictly minimal):**
   - `cafe_id`, `device_id`, `device_code`
   - Per enabled staff member: `{ staff_user_id, display_name, role, permissions_snapshot, pin_salt, pin_verifier_hash, pin_version, failed_attempts, locked_until }`
   - `offline_auth_synced_at`, `offline_auth_expires_at`
   - **Never stored locally:** plaintext PINs, account passwords or password hashes, server session secrets, other cafes' data, or customer phone directories.
4. **Expiry rules (per-cafe configurable defaults):**
   - **Offline unlock window:** **72 hours** from last successful online sync (`offline_auth_expires_at`). After expiry, online login is mandatory before issuing new bills. *(Owner/Manager can tighten to 24h for higher security.)*
   - **Idle screen lock:** Auto-locks POS screen after configurable inactivity (default **15 minutes**) — requires PIN tap to resume.
   - **Clock-tamper guard:** Track monotonic last-seen timestamp; if the device clock jumps backward by >5 minutes relative to the last recorded event/bill, force online re-authentication before further offline unlocks (prevents extending expiry by winding the clock back).
5. **Lockout rules:**
   - **5 consecutive wrong PIN attempts** on a staff profile → **5-minute lockout**.
   - **10 consecutive wrong attempts** → **15-minute lockout**.
   - **15 consecutive wrong attempts** → **staff profile locked offline** until online reset by Manager/Owner.
   - Every failed/locked attempt is logged locally in an outbox event and pushed to `audit_logs` on reconnect.
   - **Honest security limit:** Local lockouts, expiry timers, and clock guards run inside the browser. They **cannot stop someone who has direct physical/developer-tool access to the browser storage or IndexedDB files** from resetting local counters or attempting offline guesses against the PBKDF2-SHA256 verifier (high iterations slow guessing but cannot eliminate it). Prompt device revocation, PIN resets, and physical device security remain essential.
6. **Revocation on reconnect:**
   - The instant connectivity returns (before resuming online ordering), the device runs `POST /staff/devices/:id/sync-auth` sending its cached `staff_user_id + pin_version` list.
   - The server removes any deactivated/terminated staff member, updates changed roles/permissions, invalidates bumped `pin_version` hashes, and marks the device revoked if `devices.status = 'REVOKED'` (immediately wiping cached PIN verifiers — **after** warning/preserving any unsynced bills per §8.4!).
   - Bills legitimately created **before** reconnect by a staff member who was revoked while offline are **preserved for audit** and flagged `created_by_revoked_staff = true` for Owner review.
7. **Browser crypto note:** Verify PBKDF2/Web Crypto (`crypto.subtle`) vs Argon2 WASM performance on low-end Android tablets before implementation (**Unverified**). Using high-iteration PBKDF2-SHA256 via native Web Crypto avoids shipping WASM if tablets struggle, while keeping Argon2id on the server.

---

## 5. Order State Handling & Device Acknowledgement

1. **Single authoritative state machine (`orders` module):** Dedicated transition functions (`acknowledgeOrder`, `acceptOrder`, `rejectOrder`, `startPreparing`, `markReady`, `cancelOrder`, `expireOrder`, etc.) — **never** a generic `PATCH /orders/:id { status }`.
2. **Separate order & payment state machines:** Defined in [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md) §5. Cross-state changes (e.g., cancelling a `PAID` order → `CANCELLED` + `REFUND_PENDING`, or cancelling an unpaid pre-prep order → `CANCELLED` + `VOIDED`) execute atomically in **one PostgreSQL transaction**.
3. **No `QUEUED` state (D-08):** Accepted orders due now transition directly to `PREPARING` (label: **"Make now"**). Scheduled orders stay in `NOT_YET` until automatically promoted.
4. **Concurrency safety:** Conditional atomic updates (`UPDATE ... WHERE id = $1 AND status = $expected`) or `SELECT ... FOR UPDATE` inside transactions prevent race conditions (e.g., customer cancel vs scheduler promotion).
5. **60-second cafe device acknowledgement (D-09):**
   - Online self-service orders save in **`PENDING_ACK`** with `ack_deadline_at = now() + 60s`.
   - Server pushes the order immediately via SSE; the cafe device auto-calls `POST /staff/orders/:id/ack` upon persisting/displaying the alert (no human tap needed just to acknowledge receipt).
   - On ACK: server stamps `confirmed_at` and routes automatically (`PENDING_ACCEPTANCE` / `NOT_YET` / `PREPARING`).
   - Background ticker checks `WHERE order_status = 'PENDING_ACK' AND ack_deadline_at <= now()` every **5 seconds** → transitions to **`EXPIRED`** (`cafe_device_no_ack`), flags `REFUND_PENDING` if any payment was captured, and notifies the customer.
6. **Idempotency (BR-08):** Client generates a UUID `Idempotency-Key` per checkout attempt and per offline bill. Server enforces `UNIQUE (cafe_id, idempotency_key)` and returns the originally created order on retries.
7. **Immutable audit trail:** Sensitive actions (manager `READY` cancel, settle/waive unpaid no-show, refund, offline price-mismatch acknowledgement, role/PIN change, menu price change, erasure) write an append-only `audit_logs` record in the same transaction.

---

## 6. Pre-Arrival Scheduling & Stage 1 Live Location

1. **Durable DB-backed scheduling (no in-memory timers):** Pre-arrival orders store `arrival_window_start`, `arrival_window_end` (5-minute window), and `scheduled_prep_at = arrival_window_start - max_item_prep_time - cafe_prep_buffer_min` (buffer is per-cafe setting, default 2 min; OQ-11). Server restarts never lose scheduled orders.
2. **In-process polling ticker (Stage 1):** Runs every **15 seconds** (using `FOR UPDATE SKIP LOCKED` for multi-instance safety), selects due `NOT_YET` orders (`scheduled_prep_at <= now()`), promotes them atomically to **`PREPARING`** (**"Make now"**), and emits an SSE event to the kitchen screen.
3. **`"I've arrived"` button (D-05):** Immediately calls `POST /orders/:id/arrived`, stamps `customer_arrived_at`, and promotes `NOT_YET` → `PREPARING` (**"Make now"**) with an audible/visual cue on the kitchen screen.
4. **Stage 1 optional foreground live location (D-05 — DISPLAY ONLY):**
   - Strictly opt-in via browser `navigator.geolocation.watchPosition()` **only while the tracking page stays open** (never background GPS).
   - **Stage 1 behavior:** Live location updates **only** display an **"Approaching"** status badge (and optional coarse distance/direction if cafe coordinates are configured) to kitchen/counter staff. **It does NOT alter `scheduled_prep_at` or preparation start time in Stage 1.**
   - Stored **ephemerally** (short-TTL in-memory or overwritten nullable columns cleared immediately when order reaches `READY`/`COMPLETED`/`CANCELLED`/`EXPIRED`) — no location trail is retained.
   - If customer closes the page, locks phone, or denies permission, the order runs identically off the 5-minute window + `"I've arrived"` button.
   - Zero paid maps/routing API needed in Stage 1.

---

## 7. Live Updates to the Kitchen

| Option | Pros | Cons | Fit for `.ZIP` |
|---|---|---|---|
| **Short Polling** (every 3–5s) | Works through any proxy; trivial to debug; stateless. | Extra HTTP traffic; 3–5s latency. | Great **fallback** when SSE drops. |
| **Server-Sent Events (SSE)** + REST | One-way push fits kitchen/status feeds; native `EventSource` reconnect + `Last-Event-ID`; plain HTTPS. | One-way (actions use REST `POST`); HTTP/1.1 limits ~6 concurrent streams per origin (HTTP/2 removes this). | **Primary choice** for Stage 1. |
| **WebSockets** | Full duplex, minimal frame overhead. | More complex reconnect/auth/proxy/scaling overhead. | Deferred (unnecessary in Stage 1). |

- **Primary:** SSE streams (`GET /staff/kitchen/stream`, `GET /public/orders/:token/stream`) + idempotent REST `POST` for staff taps/ACKs.
- **Catch-up & fallback:** Monotonic event IDs + `Last-Event-ID` / snapshot refresh on reconnect; transparent fallback to **3-second HTTP polling** if SSE disconnects >10s.
- **Device heartbeat & online pause (D-06):** Active cafe POS/kitchen device sends a heartbeat every **15 seconds**. No heartbeat for **per-cafe timeout (default 60 seconds)** — or manual "Go Offline" toggle — marks the cafe `OFFLINE` and **pauses online customer ordering** (BR-19).
- **Keep-awake:** Use Screen Wake Lock API where supported + prominent red disconnect banner. *(Support varies across older Android browsers — **Unverified**; test per cafe tablet.)*

---

## 8. Offline Billing, Printing & Data Safety

### 8.1 Unified Swappable Printing Architecture (`PrinterAdapter`)

`.ZIP` must work across **any independent cafe's hardware** without rewriting business/POS logic. All printing flows through **one interface** with **swappable transport adapters** configured per device and printer (`devices` & `printers` tables in [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md)):

```text
POS / Kitchen App
   └─► PrintJobService (builds station-routed ESC/POS byte buffer + retries + reprint log)
          └─► PrinterAdapter interface
                { connect(), printKot(job), printReceipt(job), testPrint(), getStatus() }
                ├─► LanTcpAdapter           (RAW TCP:9100 via local print bridge / native shell)
                ├─► UsbEscPosAdapter        (USB via local print bridge / native shell)
                ├─► BluetoothEscPosAdapter  (Classic BT SPP / BLE via Android bridge / native shell)
                ├─► BrowserPrintFallback    (window.print() — manual dialog, last-resort fallback)
                └─► MockPrinterAdapter      (dev & automated Vitest tests)
```

- **Why a tiny local print bridge / thin native shell is recommended over pure browser WebUSB/Web Bluetooth:**
  - Pure browser APIs (`WebUSB`, `Web Serial`, `Web Bluetooth`) break silently across OS/browser updates, are **completely unsupported on iOS Safari**, require replacing Windows vendor spooler drivers with WinUSB (which breaks other apps on Windows PCs!), and trigger flaky Android permission prompts.
  - A **single small ESC/POS print service** speaking one standard HTTP/IPC contract to the PWA works cleanly with **any standard 58mm/80mm ESC/POS thermal printer** and keeps our POS web code identical across Windows and Android.

### 8.2 Platform & Transport Comparison (Windows & Android)

| Combination | Recommended Adapter Path | Real-World Limits / Caveats | Build Priority | Support Status |
|---|---|---|---|---|
| **Windows + LAN (`TCP:9100`)** | PWA → **Windows Local Print Bridge** (Go/Node tray service) → RAW TCP:9100 | Most reliable cafe setup (shared across counter + kitchen!). Needs static IP/DHCP reservation for printer. Check Chrome **Private Network Access (PNA)** / HTTPS→`127.0.0.1` policy (**Unverified** on latest Chrome). | **Build 1st (P0)** | **Untested — Unsupported until certified** |
| **Windows + USB** | PWA → **Windows Local Print Bridge** → OS raw spooler / USB ESC/POS | Avoids WinUSB driver hijacking by routing raw ESC/POS through Windows print spooler or vendor driver (**Unverified** per printer model). | **Build 1st (P0)** | **Untested — Unsupported until certified** |
| **Android + LAN (`TCP:9100`)** | PWA → **Android Print Bridge app** (or Capacitor shell) → RAW TCP:9100 | Needs printer + tablet on same local Wi-Fi/LAN; background Android service can be killed by OEM battery savers (**Unverified** per OEM). | **Build 2nd (P1)** | **Untested — Unsupported until certified** |
| **Android + Bluetooth** | PWA → **Android Print Bridge / Capacitor shell** → BT Classic SPP (or BLE) | Classic BT pairing drops, single-device lock, distance limits, Android 12+ `BLUETOOTH_CONNECT` runtime permissions, and OEM sleep quirks (**Unverified** per model). | **Build 2nd (P1)** | **Untested — Unsupported until certified** |
| **Android + USB (OTG)** | PWA → **Android Print Bridge / Capacitor shell** → Android USB Host API | Requires OTG cable + power pass-through if tablet charges over same port; USB permission popups on reboot unless granted permanently. | **Build 3rd (P2)** | **Untested — Unsupported until certified** |
| **Windows + Bluetooth** | PWA → **Windows Local Print Bridge** → BT virtual COM port | Windows BT virtual COM ports are notoriously unstable and drop on sleep. Recommend LAN or USB instead. | **Build last (P3)** | **Untested — Unsupported until certified** |
| **Any OS + iOS Safari / Generic Browser** | `BrowserPrintFallback` (`window.print()`) | **Not silent** — shows OS print dialog every ticket; poor thermal roll sizing unless configured. Emergency fallback only. | Always available as fallback | Fallback only |

### 8.3 Tested-Hardware List (Certification Gate)

> **Policy:** **Any OS + transport + printer model NOT listed below as `Passed` is officially UNSUPPORTED** (cafes may try `BrowserPrintFallback` at their own risk, never advertised as supported).

| Hardware Combo ID | OS & Version | Transport | Printer Make / Model | Paper Width | Bridge Version | Silent KOT | Auto-Reconnect | Trial Notes | Status |
|---|---|---|---|---|---|---|---|---|---|
| *(none certified yet)* | Windows 10/11 | LAN `TCP:9100` | TBD (test during first trial onboarding) | 80mm / 58mm | TBD | — | — | — | **Untested (Unsupported)** |
| *(none certified yet)* | Windows 10/11 | USB | TBD | 80mm / 58mm | TBD | — | — | — | **Untested (Unsupported)** |
| *(none certified yet)* | Android *(ver TBD)* | LAN `TCP:9100` | TBD | 80mm / 58mm | TBD | — | — | — | **Untested (Unsupported)** |
| *(none certified yet)* | Android *(ver TBD)* | Bluetooth | TBD | 58mm / 80mm | TBD | — | — | — | **Untested (Unsupported)** |

*(Add a row for each real printer tested with pass/fail results before supporting it in production.)*

### 8.4 Offline Invoice Numbering (Per Device & Financial Year)

Indian GST Rule 46(b) requires consecutive, unique tax invoice numbers per financial year (April 1 – March 31) with **no gaps or collisions** — which breaks if two offline devices share one counter!

- **Strategy:** Assign every billing device (`devices`) a **separate consecutive invoice series** scoped by `(cafe_id, device_id, financial_year)`.
  - **16-character format *(per-cafe configurable; CA to confirm)*:** **`{CAFE2}{DEV2}/{FY4}/{SEQ6}`** — e.g., `A1D1/2627/000001` through `A1D1/2627/999999` (`2 + 2 + 1 + 4 + 1 + 6 = 16` characters exact max under Indian GST Rule 46(b)!).
  - **Code validation:** `CAFE2` (`^[A-Z0-9]{2}$`, **unique across cafes sharing the same `gstin`**); `DEV2` (`^[A-Z0-9]{2}$`, unique per cafe, e.g., `D1`, `D2`, `WB` for online virtual series); `FY4` (`^\d{4}$`, e.g., `'2627'` for `Apr 1, 2026 – Mar 31, 2027`); `SEQ6` (`000001`..`999999`).
  - **Kitchen order numbers while offline:** Separate device-scoped daily number **`{DEV2}-{DAILY_SEQ}`** (e.g., `D1-001`, `D2-001`, `WB-001`), unique per `(cafe_id, business_date, order_number)` so offline devices never collide!
- **No collisions:** Different devices hold distinct `device_code`s (`D1`, `D2`, ...), and cafes sharing a GSTIN hold distinct `invoice_cafe_code`s (`A1`, `A2`), so invoices can **never** collide across devices or outlets under one GSTIN.
- **No gaps:** Each device stores `next_sequence` in IndexedDB and increments it inside the **same IndexedDB transaction** that persists the bill (before printing). Re-tries carry the exact same `idempotency_key` and `invoice_number`, so sync never skips or duplicates a number.
- **Unknown menu version on sync:** If an offline bill references a `menu_version_id` the server does not recognize (or `null`), the server **never rejects the bill** — it persists the bill with `menu_version_id = NULL` and records a `price_mismatch_flags` row (`UNKNOWN_MENU_VERSION`) for Manager/Owner review.
- **Database uniqueness:** PostgreSQL enforces `CHECK (length(invoice_number) <= 16)`, `UNIQUE (cafe_id, device_id, financial_year, sequence_number)`, `UNIQUE (cafe_id, invoice_number)`, and `UNIQUE (gstin, invoice_number) WHERE gstin IS NOT NULL`.
- **Device wipe / replacement recovery:** If a billing device loses local IndexedDB storage before syncing, **do NOT reuse its old `device_code`** — revoke it and provision a **new `device_code`** (`D3`) starting at `1`.
- **Compliance gate (`OQ-06`):** **Exact GST invoice numbering format, series rules, max 16-char length compliance, credit-note/cancelled-bill rules, and tax rates MUST be confirmed by a qualified CA/accountant before live cafe billing.**

### 8.5 Offline Data Safety (Preventing Lost Unsynced Bills)

Because browser storage can be evicted under disk pressure or cleared manually by staff, the POS **must** enforce all four protections:

1. **Persistent storage request:** On POS device registration and every startup, call `navigator.storage.persist()` (plus display `navigator.storage.estimate()` health to Owner/Manager if quota runs low). If persistence is **denied**, display a persistent amber warning banner instructing staff not to close/clear browser data while offline. *(Support differs across browsers/private windows — **Unverified**; never allow private/incognito mode for offline billing.)*
2. **Always-visible unsynced bill count:** Header badge shows exact count + age of oldest unsynced bill (e.g., **`3 bills waiting to sync · oldest 12m ago`**). Turns amber >5 min offline or red if any bill fails sync validation.
3. **Hard warning before logout / tab close:**
   - **Logout blocked with strong confirmation modal** whenever `unsynced_bill_count > 0` (explicitly naming how many bills & total ₹ value are NOT yet on the server; recommends reconnecting & syncing first; only Manager/Owner override allowed).
   - Register `beforeunload` warning when unsynced bills exist.
   - Revoking a device from the dashboard does **not** silently drop unsynced bills — server accepts/quarantines them under `created_by_revoked_staff` / audit review first, **then** wipes local state.
4. **Menu snapshot & price-mismatch sync:** Each offline bill records `menu_version_id` and unit/tax snapshots. On reconnect, server deduplicates via `idempotency_key`, validates prices against the server's historical version, **saves every real bill** (never drops cash collected), and creates `price_mismatch_flags` for Manager/Owner sign-off before day-end close.

---

## 9. WhatsApp Integration (Mock Adapter First)

1. **Adapter boundary (`whatsapp` module):** Single interface (`sendOtp`, `sendOrderUpdate`, `verifyWebhookSignature`) isolating business code from any vendor.
2. **Stage 1 implementation = `MockWhatsAppAdapter`:** Until a provider is chosen and approved, `.ZIP` uses a **mock adapter** that logs structured dev events / returns controllable test OTP outcomes (never pretends a real WhatsApp message was sent in production!). Production self-service verification **cannot go live** until a real adapter is plugged in and approved.
3. **Future provider options (post-selection):** Direct Meta WhatsApp Business Cloud API vs Indian BSP (e.g., Gupshup, Interakt, Wati). Exact pricing, template approval SLAs, and Meta authentication/utility template rules in India are **Unverified**.
4. **Reliability (Transactional Outbox — ZERO raw OTPs):** Outbound non-OTP status messages are written to `notification_outbox` inside the business transaction; worker sends asynchronously with exponential backoff and dead-letter visibility. **Raw OTPs are NEVER stored in `notification_outbox`** — OTP dispatch invokes the WhatsApp adapter directly with the ephemeral code immediately after persisting its hash in `whatsapp_otp_challenges`, logging only non-sensitive metadata (`challenge_id`, `template_key`, `provider_message_id`).
5. **Inbound webhooks:** Verify HMAC signature header; process idempotently by provider `message_id`.
6. **Fallback (OQ-02):** If WhatsApp delivery fails, direct the customer to order at the counter. Never skip verification silently.
7. **Manual offers (BR-13):** Stage 1 promotional offers stay **manual** by the owner to customers with `marketing_opt_in = true` only.

---

## 10. Hosting Options & Failure Handling

### Hosting Comparison (Stage 1 — India Independent Cafes)
| Option | Pros | Cons | Approx. Cost / Notes |
|---|---|---|---|
| **PaaS + Managed Postgres** (e.g., Render, Railway, Fly.io) | Zero OS patching; fast deploys; simple env/secrets; built-in TLS. | Verify India/Mumbai vs Singapore region availability and latency. | **Unverified** — check current pricing & region list before provisioning. |
| **VPS + Managed Postgres** (e.g., DigitalOcean Bangalore `BLR1` + Managed DB) | Predictable low cost; **India data residency (`BLR1`)** supports DPDP posture; simple Docker setup. | Founders manage OS/firewall updates on app box. | **Unverified** — verify current pricing & SLA. |
| **AWS / GCP Mumbai (`ap-south-1` / `asia-south1`)** | Strongest Indian enterprise ecosystem, KMS, RDS. | Steep IAM/networking overhead for a 2-person startup. | Overkill for Stage 1; revisit post-PMF. |

> **Recommended Stage 1:** Single Node.js (**Fastify**) app container + **Managed PostgreSQL** in an **India region** (preferred for latency & DPDP) or Singapore fallback, HTTPS everywhere, **automated daily encrypted backups + PITR**, and a **tested restore drill** before live cafe traffic.

### Failure Handling Matrix
| Failure Mode | System Behavior |
|---|---|
| **Cafe Wi-Fi drops** | Heartbeat stops → after per-cafe timeout (default 60s), cafe marked `OFFLINE` and online ordering pauses. POS unlocks with offline staff PIN, uses IndexedDB + per-device invoice series + local print adapter. Reconnect syncs idempotently & flags price mismatches. |
| **Cafe device asleep / crashed during online order** | Device doesn't ACK within 60s → order auto-expires (`EXPIRED`), customer notified, `REFUND_PENDING` set if payment captured. |
| **Customer Wi-Fi drops on submit** | Client retries with same `Idempotency-Key` → server returns original order (zero duplicates). |
| **Server restarts mid-schedule** | `scheduled_prep_at`, `ack_deadline_at`, and `notification_outbox` live in PostgreSQL — ticker resumes automatically on boot. |
| **Thermal printer jams / disconnects** | Order is already saved in DB/IndexedDB and visible on kitchen queue screen (**"Make now"**); staff see clear error + **"Reprint KOT"** button. |
| **Browser storage cleared / device wiped offline** | Prevented proactively via `navigator.storage.persist()`, unsynced bill count badge, and logout/close warnings. If lost anyway, revoke old device & issue a **new `device_code`** so invoice series never collide. |
| **WhatsApp provider outage** | Outbox retries with backoff; OTP failure directs customer to counter; live web status continues via SSE/polling. |
| **PostgreSQL outage** | API returns clean `503` (never partial writes); offline billing continues on cafe POS devices until DB recovers. |

---

## 11. Justified Packages & External Services *(Nothing Installed Yet)*

| Package / Service | Status | Justification |
|---|---|---|
| **Node.js 22+ & TypeScript** | **Chosen** | Founder-selected runtime/language (`HANDOFF.md` §8); strict typing prevents state-machine & money bugs. |
| **Fastify** | **Chosen** | Lightweight, high-performance REST framework with strong TypeScript support, clean SSE streaming, schema validation hooks, and built-in Pino integration. |
| **PostgreSQL** | **Chosen** | ACID transactions, **composite tenant foreign keys `(cafe_id, id)`**, `FOR UPDATE SKIP LOCKED` scheduling, integer paise math. |
| **Prisma ORM** | **Chosen** | Founder-selected (`HANDOFF.md` §8); type-safe queries and reproducible SQL migrations. *(Verify raw SQL helpers for `SKIP LOCKED` / conditional updates.)* |
| **Zod** | **Chosen** | Founder-selected (`HANDOFF.md` §8); runtime request & env validation. |
| **Argon2 (`@node-rs/argon2` or `argon2`)** | Proposed | Industry-standard memory-hard hashing for staff passwords & server-side PIN hashes. |
| **Pino** | Included with Fastify | Structured JSON logging with redaction hooks so phone numbers, OTPs, PINs, and tokens never leak into logs. |
| **Vitest (+ test PostgreSQL DB)** | **Chosen** | Founder-selected (`HANDOFF.md` §8); fast unit & integration tests for RBAC, composite-FK tenant isolation, concurrency, offline sync, and idempotency. |
| **Integer paise helpers** | Built-in | Store all money in integer paise (`INR × 100`) — zero floating-point rounding bugs. |
| **WhatsApp adapter (`MockWhatsAppAdapter`)** | **Chosen for Stage 1 dev** | Real provider (Meta Cloud API vs Indian BSP) TBD before production trial. |
| **Managed PostgreSQL + App Host** | Provider TBD | Automated backups, patching, HTTPS, India-region latency. |

*Explicitly deferred (do NOT add in Stage 1):* Redis, Kafka/RabbitMQ, microservices, Kubernetes, GraphQL, Elasticsearch, Express 5, payment gateway SDKs (Stage 2), external LLM SDKs (Stage 3).

---

## 12. Open Decisions & Unverified Items

### Decisions Needing Approval / Verification
1. **WhatsApp provider:** Using `MockWhatsAppAdapter` until founder picks Direct Meta Cloud API vs an Indian BSP (must be selected + approved before live customer ordering).
2. **Hosting provider & region:** VPS + Managed Postgres in India (e.g., DigitalOcean `BLR1`) vs PaaS (Render / Railway / Fly.io — verify Mumbai vs Singapore latency).
3. **First hardware combo to test & certify:** Choose initial Windows/Android + LAN/USB/BT thermal printer pair(s) to run the tested-hardware list certification before shipping silent printing.
4. **GST rules & invoice format (`OQ-06`):** Tax rates, inclusive/exclusive handling, **max 16-char invoice numbering format**, credit-note/cancelled-bill rules, and FY cutover **must be confirmed by a qualified CA/accountant before live billing**.

### Unverified Technical Items
- Exact thermal printer driver / raw spooler / ESC/POS quirks across models (every untested combo remains **Unsupported**).
- Chrome Private Network Access (PNA) & HTTPS-to-`127.0.0.1` behavior for a local print bridge on latest Windows/Android Chrome.
- Android OEM background battery optimization killing local print bridge services.
- Browser Web Crypto (`PBKDF2`) vs Argon2 WASM latency on low-end Android tablets for offline PIN unlock.
- `navigator.storage.persist()` grant behavior across Windows Chrome / Android Chrome versions and tablets.
- Screen Wake Lock API reliability on cafe kitchen tablets.
- Current Meta WhatsApp Cloud API vs Indian BSP pricing, template approval timelines, and India auth template rules.
- Current hosting pricing, starter tiers, backup retention, and India region availability.
- Legal review of DPDP Act 2023 / DPDP Rules (Nov 2025) for backup retention, Data Fiduciary/Processor contracts, and erasure SLA.
