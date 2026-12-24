# .ZIP — System Architecture

> **Status:** Planning baseline (documentation only; **no database schema or code yet**).
> **Source of truth:** [HANDOFF.md](HANDOFF.md) · [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md) · [FEATURE_PARITY.md](FEATURE_PARITY.md) · [CUSTOMER_INSIGHTS.md](CUSTOMER_INSIGHTS.md)
> **Rule:** Every package, external service, and unverified claim is explicitly justified or marked **Unverified**.

---

## 1. Architectural Style: Modular Monolith

`.ZIP` will be built as a **single deployable modular monolith** (Node.js 22+, TypeScript, PostgreSQL, Prisma ORM, REST APIs, Zod) rather than microservices.

### Why a modular monolith fits a 2-person startup
- **Atomic correctness:** Creating an order, validating prices, enforcing idempotency, writing audit logs, and checking BR-06 unpaid balances happen inside **one PostgreSQL transaction** — no distributed sagas or eventual-consistency bugs.
- **Low operational burden:** One API service + one PostgreSQL database + one scheduled worker loop (inside the same process in Stage 1) keeps deployment, debugging, and backups manageable for two founders.
- **Clean extraction seams:** Each domain lives in its own folder (`src/modules/<name>`) with clear public service interfaces and no cross-module direct table writes. If a module (e.g., analytics or WhatsApp worker) ever needs scaling independently years later, it can be extracted cleanly.

---

## 2. Module Boundaries & Dependency Direction

No circular dependencies are allowed. Modules talk to each other only through exported **service interfaces**, never by importing another module's internal Prisma queries.

```mermaid
flowchart TD
    shared["shared (config, errors, logger, clock, idempotency, db)"]
    auth["auth (staff sessions, customer WA sessions, RBAC)"]
    audit["audit (immutable audit logs)"]
    cafes["cafes (profile, hours, settings, tables, online/offline state)"]
    menu["menu (categories, items, modifiers, availability, menu versions)"]
    customers["customers (profiles, consent log, erasure/anonymization)"]
    whatsapp["whatsapp (BSP adapter, OTP, transactional outbox)"]
    orders["orders (cart pricing, state machine, 60s device ACK, visits)"]
    prearrival["pre-arrival (5-min window, scheduler, foreground location, I've arrived)"]
    kitchen["kitchen (Not yet / Make now / Ready queue, SSE stream, heartbeat)"]
    payments["payments (Cash/UPI manual verify, settle/waive, refunds)"]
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
  server.ts              # HTTP bootstrap, graceful shutdown, in-process scheduler
  app.ts                 # Middleware stack (CORS, cookies, security headers, errors)
  shared/                # env validation, Prisma client, logger, error types, tenant context
  modules/
    auth/
    audit/
    cafes/
    menu/
    customers/
    orders/
    pre-arrival/
    kitchen/
    payments/
    offline-sync/
    feedback/
    whatsapp/
    analytics/
    insights/
```

---

## 3. Multi-Cafe Data Isolation

One Bite is the first demo cafe, **not** a hardcoded singleton. Every business record is isolated per cafe from day one.

1. **Shared database, `cafe_id` column:** Every tenant-scoped entity carries `cafe_id` (foreign key to `cafes`). Composite unique keys include `cafe_id` (e.g., `(cafe_id, idempotency_key)`, `(cafe_id, phone_normalized)`).
2. **Server-derived tenant context (never trust client `cafe_id`):**
   - **Staff requests:** `cafe_id` comes from the verified staff session + membership table check (verifying the user holds an active role at that cafe). If a user owns multiple cafes, switching active cafe verifies membership on every request.
   - **Public browsing:** Resolved from the cafe's URL slug / signed QR token (`GET /public/:cafeSlug/menu`). Never exposes internal IDs or customer PII.
   - **Customer ordering/tracking:** Scoped strictly to `(cafe_id, customer_id)` bound inside the verified customer session cookie (or signed order-tracking token).
3. **Scoped data-access helper:** Repository methods require an explicit `TenantContext { cafeId, actor }` parameter so developers cannot accidentally omit a `where: { cafeId }` filter.
4. **Automated isolation tests:** Every backend milestone includes Vitest integration tests proving Cafe A's staff/customers get `403`/`404` when reading or mutating Cafe B's IDs.
5. **Future defense-in-depth (Stage 3+):** PostgreSQL **Row-Level Security (RLS)** can be layered underneath the app filter later without changing API contracts. Skipped in Stage 1 to avoid overcomplicating Prisma connection pooling for a 2-person team.

---

## 4. Staff & Customer Authentication

Staff and customers use **separate authentication surfaces and cookie names** so a customer session can never access staff routes.

| Aspect | Staff (`Barista/Staff`, `Manager`, `Owner`) | Customers (`Customer`) |
|---|---|---|
| **Browsing** | N/A | **No login required** for menu, prices, availability (D-03). |
| **Login / Verification** | Email/phone + strong password (hashed with **Argon2id**). Optional PIN quick-switch on shared cafe tablets later (Stage 2, **Unverified** UX trade-off). | **WhatsApp verification code (OTP)** when placing a self-service order (D-03). Rate-limited per phone + IP. |
| **Session Mechanism** | Opaque random token (256-bit) stored **hashed** in PostgreSQL `sessions` table. Delivered via `HttpOnly`, `Secure`, `SameSite=Lax` cookie. | Separate short-lived opaque session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`) bound to `(cafe_id, customer_id)` — plus signed opaque token links for order tracking & <15-sec feedback. |
| **CSRF Protection** | `SameSite=Lax` + Origin header check on state-changing requests (and double-submit CSRF token if frontend ever runs on a separate subdomain). | Same protections on state-changing customer POST/PATCH requests. |
| **Revocation** | Instant server-side delete on logout, role change, or staff termination. | Expiry-based (configurable default: e.g., 7 days on trusted personal device, revocable on phone change/erasure). |
| **Authorization** | RBAC checked on every route via explicit permission map (`order.cancel_ready`, `payment.waive`, `offline.ack_mismatch`, etc.) + `cafe_id` scope. | Strictly `order.customer_id === session.customer_id && order.cafe_id === session.cafe_id` (BR-10). |

> **Rule:** Never store raw OTPs, session tokens, or passwords in the database — always store cryptographic hashes. Never use client-side `localStorage` for auth tokens.

---

## 5. Order State Handling & Device Acknowledgement

1. **Single authoritative state machine (`orders` module):** All status changes go through dedicated transition functions (`acknowledgeOrder`, `acceptOrder`, `rejectOrder`, `startPreparing`, `markReady`, `cancelOrder`, `expireOrder`, etc.) — **never** a generic `PATCH /orders/:id { status }`.
2. **Separate order & payment state machines:** As defined in [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md) §5 (`order_status` vs `payment_status`). Transitions that cross both (e.g., cancelling a `PAID` order → `CANCELLED` + `REFUND_PENDING`, or cancelling an unpaid pre-prep order → `CANCELLED` + `VOIDED`) execute atomically in **one PostgreSQL transaction**.
3. **No `QUEUED` state (D-08):** Accepted orders due now transition straight to `PREPARING` (displayed as **"Make now"**). Scheduled orders stay in `NOT_YET` until automatically promoted.
4. **Concurrency safety:** Use conditional atomic updates (`UPDATE ... WHERE id = $1 AND status = $expected`) or `SELECT ... FOR UPDATE` inside a transaction so two simultaneous taps (e.g., customer cancels at the exact millisecond the scheduler promotes `NOT_YET` → `PREPARING`) cannot both succeed.
5. **60-second cafe device acknowledgement (D-09):**
   - Online self-service orders save in **`PENDING_ACK`** with `ack_deadline_at = now() + 60s`.
   - Server pushes the order immediately to the cafe device via SSE (Section 7); device automatically calls `POST /staff/orders/:id/ack` upon persisting/displaying the alert (no human tap needed just to confirm receipt!).
   - On ACK: server stamps `confirmed_at` and runs routing (`PENDING_ACCEPTANCE` / `NOT_YET` / `PREPARING`).
   - Background ticker checks `WHERE status = 'PENDING_ACK' AND ack_deadline_at <= now()` every **5 seconds** → transitions to **`EXPIRED`** (`cafe_device_no_ack`), flags `REFUND_PENDING` if any payment was captured, and notifies the customer via live status + WhatsApp outbox.
6. **Idempotency (BR-08):** Client generates a UUID `Idempotency-Key` per checkout attempt (and per offline bill). Server enforces uniqueness on `(cafe_id, idempotency_key)` and returns the originally created order on retries.
7. **Immutable audit trail:** Sensitive actions (manager `READY` cancel, settle/waive unpaid no-show, refund, offline price-mismatch acknowledgement, role change, menu price change, erasure) write an append-only audit entry in the same transaction.

---

## 6. Pre-Arrival Scheduling

1. **Durable DB-backed scheduling (no in-memory timers):** Every pre-arrival order stores `arrival_window_start`, `arrival_window_end` (5-minute window), and `scheduled_prep_at = arrival_window_start - max_item_prep_time - buffer` (default buffer: 2 min, configurable; OQ-11). Server restarts never lose scheduled orders.
2. **In-process polling ticker (Stage 1):** A lightweight ticker inside the Node.js server runs every **15 seconds** (using `FOR UPDATE SKIP LOCKED` so future multi-instance deployments stay safe), selects due `NOT_YET` orders (`scheduled_prep_at <= now()`), promotes them atomically to **`PREPARING`** (**"Make now"**), and emits an SSE event to the kitchen screen.
3. **`"I've arrived"` button (D-05):** Immediately calls `POST /orders/:id/arrived`, flags `customer_arrived_at`, and promotes `NOT_YET` → `PREPARING` (**"Make now"**) in the same transaction — playing an audible/visual cue on the kitchen screen.
4. **Optional foreground live location (D-05):**
   - Strictly opt-in via browser `navigator.geolocation.watchPosition()` **only while the tracking page is open**.
   - Never depends on background GPS or service-worker location.
   - Server receives periodic coarse ETA/distance updates *in memory or ephemeral short-TTL fields* (rate-limited, never retained permanently after order completion) to optionally pull `scheduled_prep_at` slightly earlier/later if within safe bounds.
   - If customer closes the page, locks phone, or denies permission, the order still runs cleanly off the 5-minute window + `"I've arrived"` button.
   - *Note:* Pure straight-line/walking-speed estimation needs no paid map API in Stage 1; third-party routing APIs (e.g., Google Maps) are optional and unverified for cost.

---

## 7. Live Updates to the Kitchen

### Transport Comparison
| Option | Pros | Cons | Fit for `.ZIP` |
|---|---|---|---|
| **Short Polling** (e.g., every 3–5s) | Works behind every proxy/firewall; trivial to debug; stateless. | Extra HTTP load at scale; 3–5s delay; chatty on battery/mobile data. | Great **fallback** when SSE drops. |
| **Server-Sent Events (SSE)** + REST | One-way server→client fits kitchen queue & customer status perfectly; native browser `EventSource` with automatic reconnect & `Last-Event-ID`; standard HTTPS (no WS upgrade proxy issues); tiny code footprint. | One-way only (kitchen taps use normal REST `POST`); HTTP/1.1 limits ~6 connections per domain per browser tab group (HTTP/2 removes this). | **Best primary choice** for Stage 1. |
| **WebSockets** | Full bi-directional, lowest overhead. | Harder reconnect/auth handling, proxy quirks, sticky state if scaling to multiple instances, overkill when kitchen sends infrequent REST taps. | Unnecessary complexity for Stage 1. |

### Recommended Design
- **Primary:** **SSE** streams (`GET /staff/kitchen/stream` for kitchen & POS, `GET /public/orders/:token/stream` for customer status). Kitchen device writes actions (`ACK`, `Accept`, `Reject`, `Ready`, `Complete`) via standard idempotent **REST `POST`**.
- **Reconnect catch-up:** Every event carries a monotonic sequence/timestamp. On reconnect, client passes `Last-Event-ID` (or calls `GET /staff/kitchen/snapshot`) so **zero orders are ever missed** during brief Wi-Fi drops.
- **Fallback:** If SSE disconnects >10s, client falls back transparently to **3-second HTTP polling** while retrying SSE with backoff.
- **Device heartbeat & online/offline detection (D-06):** The active cafe POS/kitchen device sends a lightweight heartbeat every **15 seconds** (plus every SSE event ACK proves liveness). If the server hears **no heartbeat for 60 seconds** (or staff tap "Go Offline"), it marks the cafe `OFFLINE` and **automatically pauses online customer ordering** (BR-19).
- **Audio/wake reliability:** Screen Wake Lock API (where supported) keeps kitchen tablets awake; clear red banner warns immediately if the device disconnects. *(Exact Wake Lock support across older Android browsers: **Unverified** — test on One Bite's actual tablet.)*

---

## 8. Offline Billing & Thermal Ticket Printing

### 8.1 Platform Limits & Options Comparison (Android vs Windows)

| Approach | Offline Billing Storage | Silent KOT Thermal Printing | Android Limits | Windows Limits | Maintenance (2-Person Team) |
|---|---|---|---|---|---|
| **A. Pure PWA + Browser Print (`window.print`)** | Good (Service Worker + IndexedDB outbox) | **No** — triggers OS print dialog every bill/KOT | Slow popup every ticket; poor thermal width formatting; unreliable auto-print. | Print dialog breaks rush-hour billing unless kiosk-mode flags are configured (`--kiosk-printing`). | Lowest |
| **B. Pure PWA + Direct WebUSB / Web Serial / Web Bluetooth** | Good (IndexedDB) | Partial — raw ESC/POS bytes without dialog *if* user pairs device once | Chrome Android supports WebUSB/Web Bluetooth (varies by OEM/OS permissions; **Unverified** per printer). No Web Serial over classic BT. **iOS Safari unsupported.** | WebUSB requires WinUSB driver replacement (often breaks Windows spooler/vendor driver! **Unverified** per printer). Web Serial works for USB-COM/virtual serial printers. | Medium (brittle per-printer quirks) |
| **C. PWA + Tiny Local Print Bridge (localhost / LAN agent)** | Good (IndexedDB) | **Yes** — silent ESC/POS over LAN (`TCP:9100`), USB, or BT | Requires a small Android companion app running locally (background service subject to Android battery-killer limits — **Unverified** per OEM) **or** a separate LAN-attached bridge box. | Very reliable: tiny background service (Windows tray app) prints silently to USB/LAN ESC/POS printers. **Watch:** Chrome **Private Network Access (PNA)** / HTTPS-to-localhost mixed-content rules require proper headers or `http://127.0.0.1` loopback (**Unverified** on latest Chrome policies). | Medium |
| **D. Thin Native Wrapper (Capacitor on Android / Tauri or Electron on Windows)** | Best (SQLite + IndexedDB) | **Yes** — native ESC/POS USB/LAN/BT SDKs, zero browser popups, auto-start | Cleanest tablet/POS experience; handles Android BT permissions properly; APK sideload or Play Store distribution needed. | Native installer, silent printing, Windows startup, rock-solid offline DB; requires signing/auto-update pipeline. | Higher (2 native build targets) |

### 8.2 Recommended Staged Strategy
- **Stage 1 (Trial at One Bite):**
  - Build the POS web app as a **PWA** with **IndexedDB** storing the **offline outbox** (pending bills + `idempotency_key`) and the **latest synced menu + price version snapshot** (`menu_version_id`, items, modifiers, taxes).
  - For **silent KOT printing**, inspect One Bite's exact thermal printer model (USB vs LAN `TCP:9100` vs Bluetooth) and OS (Windows PC vs Android tablet) **before writing print code**:
    - If **Windows PC**: use a **tiny local print bridge** (Option C — Node/Go binary or tray helper sending ESC/POS to USB/LAN) *or* Chrome `--kiosk-printing` as an interim trial fallback.
    - If **Android tablet + LAN printer**: lightweight Android bridge / Capacitor shell (Option C/D) — test battery optimization behavior directly on hardware.
  - Keep a **browser-print fallback** + **"Reprint KOT"** button so printer failure never loses a saved order.
- **Stage 2+:** Evaluate a **thin Capacitor/Tauri wrapper** (Option D) once onboarding multiple cafes with diverse printers justifies maintaining native installers.

### 8.3 Offline Sync & Price-Mismatch Reconciliation Flow (D-06)
1. **Menu snapshot:** Whenever `menu_version_id` increments on the server, the online billing device downloads and persists the new version into IndexedDB (atomic swap).
2. **Offline billing:** While offline, POS computes totals using the cached `menu_version_id` and writes `{ idempotency_key, menu_version_id, items, captured_prices, tax_snapshot, payment_status, created_at_local }` into IndexedDB **before** printing the KOT.
3. **Reconnect sync:** On reconnect, device POSTs batches to `POST /staff/offline-sync/bills`.
   - Server checks `(cafe_id, idempotency_key)`: duplicates return the existing record cleanly (zero double billing).
   - Server loads the historical snapshot of `menu_version_id` (and latest menu price) and verifies line totals and taxes.
   - **Never drop a real offline bill:** If prices differ from the server's expected version (or the submitted `menu_version_id` is stale/unknown), server saves the bill, records `price_mismatch = true` with expected vs billed diff, and creates an alert for Manager/Owner acknowledgement before day-end close.
4. **Online resume:** Once the offline outbox drains and device heartbeats stabilize, the cafe returns `ONLINE` and online customer ordering automatically resumes.

---

## 9. WhatsApp Integration

1. **Adapter boundary (`whatsapp` module):** Isolate all vendor API calls behind a clean interface (`sendOtp`, `sendOrderUpdate`, `verifyWebhookSignature`) so `.ZIP` is never locked into one provider.
2. **Provider choice (Direct Meta Cloud API vs Indian BSP):**
   - **Meta WhatsApp Business Cloud API (direct):** Lower per-message markup; direct Meta app review, business verification, webhook handling, and template approval required.
   - **Indian BSP (e.g., Gupshup, Interakt, Wati, etc.):** Faster onboarding/template tools and local billing/support, with extra platform/markup fees.
   - *Exact pricing, template approval SLAs, and Meta authentication/utility template rules in India are **Unverified** — confirm before choosing vendor.*
3. **Reliability (Transactional Outbox):** Never call WhatsApp synchronously inside an order DB transaction. Write outbound messages to a DB `notification_outbox` table inside the transaction; the worker sends asynchronously with exponential backoff and dead-letter alerting.
4. **Inbound webhooks:** Verify HMAC signature header on every webhook request; process idempotently using Meta's `message_id`.
5. **Failure fallback (OQ-02):** If WhatsApp OTP fails to send or times out, show a clear retry/error message and direct the customer to order at the counter. Never silently drop an order or skip verification.
6. **Manual offers (BR-13):** Stage 1 promotional offers remain **manual** by the owner to customers with `marketing_opt_in = true` only. Automated marketing campaigns stay in Stage 2.

---

## 10. Hosting Options & Failure Handling

### Hosting Comparison (Stage 1 — India Independent Cafes)
| Option | Pros | Cons | Approx. Cost / Notes |
|---|---|---|---|
| **PaaS + Managed Postgres** (e.g., Render, Railway, Fly.io) | Zero server patching; simple git deploys; easy env/secrets; quick TLS/HTTPS. | Higher unit cost at scale; region availability varies (verify Singapore vs Mumbai latency!). | **Unverified** — check current pricing & India/SG region availability before provisioning. |
| **VPS + Managed Postgres** (e.g., DigitalOcean Bangalore `BLR1` + Managed DB) | Predictable low cost; **India data residency (`BLR1`)** helps DPDP posture; simple Docker setup. | Founders manage OS updates/firewall on app box (managed DB handles backups/failover). | **Unverified** — verify current pricing & SLA. |
| **AWS / GCP Mumbai (`ap-south-1` / `asia-south1`)** | Best Indian enterprise ecosystem, KMS, RDS, strong DPDP alignment. | Steep IAM/networking setup overhead for a 2-person startup. | Overkill for Stage 1; revisit post-PMF. |

> **Recommended Stage 1:** Single Node.js app container + **Managed PostgreSQL** in an **India region** (preferred for latency & DPDP simplicity) or Singapore fallback, behind HTTPS with **automated daily database backups + point-in-time recovery (PITR)** and a **tested restore drill** before One Bite goes live.

### Failure Handling Matrix
| Failure Mode | System Behavior |
|---|---|
| **Cafe Wi-Fi drops** | Heartbeat stops → after 60s server pauses online ordering (`OFFLINE`). POS switches to IndexedDB offline billing + local KOT print. Reconnect syncs idempotently + flags price mismatches. |
| **Cafe device asleep / crashed during online order** | Device doesn't ACK within 60s → order auto-expires (`EXPIRED`), customer notified immediately, `REFUND_PENDING` set if payment captured. |
| **Customer Wi-Fi drops on submit** | Client retries with same `Idempotency-Key` → server returns the original order (zero duplicates). |
| **Server restarts mid-schedule** | Pre-arrival `scheduled_prep_at`, `ack_deadline_at`, and `notification_outbox` live in PostgreSQL — ticker resumes automatically on startup. |
| **Thermal printer jams / offline** | Order is already saved in DB/IndexedDB and visible on kitchen queue screen (`Make now`); staff get clear error + **"Reprint KOT"** button. |
| **WhatsApp BSP outage** | Outbox retries with backoff; OTP failure directs customer to counter; live web status page continues updating independently via SSE/polling. |
| **PostgreSQL outage** | API returns clean `503` (never partial writes); offline billing continues on cafe POS devices until DB recovers. |
| **Backup / data loss** | Daily automated encrypted backups + monthly restore test in staging. PII erasure runs via anonymization so financial backups stay audit-compliant (review backup retention with legal counsel under DPDP). |

---

## 11. Justified Packages & External Services *(Nothing Installed Yet)*

| Package / Service | Justification |
|---|---|
| **Node.js 22+ & TypeScript** | Founder-selected runtime/language (`HANDOFF.md` §8); strict typing prevents state-machine & money bugs. |
| **PostgreSQL** | Relational ACID transactions, composite unique constraints (idempotency + tenant keys), `FOR UPDATE SKIP LOCKED` scheduling, reliable JSONB where needed. |
| **Prisma ORM** | Founder-selected (`HANDOFF.md` §8); type-safe queries and reproducible SQL migrations. *(Verify raw SQL escape hatches for `SKIP LOCKED` / atomic updates.)* |
| **Fastify** *(or Express 5)* | Lightweight REST framework with clean TypeScript/SSE support and low overhead. **Pick one at backend foundation milestone** (default proposal: Fastify for built-in schema hooks, performance, and Pino logging). |
| **Zod** | Founder-selected (`HANDOFF.md` §8); runtime request/env validation so untrusted input never enters domain logic. |
| **Argon2 (`@node-rs/argon2` or `argon2`)** | Industry-standard memory-hard password hashing for staff accounts (no roll-your-own crypto). |
| **Pino** | Structured JSON logging with redaction hooks so customer phone numbers, OTPs, and session tokens never leak into logs. |
| **Vitest (+ Supertest / test DB)** | Founder-selected (`HANDOFF.md` §8); fast unit & API integration tests covering RBAC, tenant isolation, concurrency, and idempotency. |
| **Integer paise math (built-in / small helper)** | Store all money in **integer paise** (`INR × 100`) — zero floating-point rounding bugs. No heavy decimal library needed unless tax rules demand it. |
| **Meta WhatsApp Cloud API or Indian BSP** | Required for D-03 transactional verification & status updates (paid per-conversation service; vendor TBD). |
| **Managed PostgreSQL + App Host** | Managed backups, patching, HTTPS, India-region latency. |

*Explicitly deferred (do NOT add in Stage 1):* Redis, Kafka/RabbitMQ, microservices, Kubernetes, GraphQL, Elasticsearch, external LLM SDKs (Stage 3), payment gateway SDKs (Stage 2).

---

## 12. Unverified Items & Decisions Needing Approval

### Decisions Needing Founder Approval
1. **HTTP framework:** Fastify *(proposed default)* vs Express 5.
2. **Offline printing approach for One Bite:** Confirm One Bite's exact **billing device OS** (Windows PC vs Android tablet) and **thermal printer model/interface** (USB vs LAN `TCP:9100` vs Bluetooth) before locking Option C (local print bridge) vs Option D (native wrapper).
3. **WhatsApp provider:** Direct Meta Cloud API vs a specific Indian BSP (Gupshup / Interakt / Wati / other) — affects onboarding timeline, approval steps, and monthly cost.
4. **Hosting provider & region:** VPS + Managed Postgres in India (e.g., DigitalOcean `BLR1`) vs PaaS (Render/Railway/Fly.io — verify Mumbai vs Singapore region).
5. **GST rules (`OQ-06`):** Still **UNCONFIRMED** pending One Bite's accountant.

### Unverified Technical Items (Must Test / Verify Before Relying On Them)
- Exact printer-driver / WinUSB / WebUSB / Web Bluetooth behavior on One Bite's actual hardware.
- Chrome Private Network Access (PNA) and HTTPS-to-`127.0.0.1` rules for a localhost print bridge on latest Chrome/Android/Windows.
- Android OEM battery optimization killing background print bridge services.
- Screen Wake Lock API reliability on One Bite's kitchen tablet browser.
- Current Meta WhatsApp Cloud API vs Indian BSP pricing, template review SLAs, and authentication template rules in India.
- Current hosting pricing, free/starter tiers, backup retention policies, and exact India region availability.
- Legal review of DPDP Act/Rules (Nov 2025) obligations for backup retention, Data Fiduciary/Processor contracts, and erasure SLA.
