# .ZIP — Product Requirements Document (PRD)

> **Status:** Active baseline — **M0–M7.6 + manual-testing fixes (`add90c6`) are implemented in code**; Phase (a)–(d) and Stages 2–4 remain **planned** (see [DEVELOPMENT_ROADMAP.md](DEVELOPMENT_ROADMAP.md)).
> **Source of truth:** [HANDOFF.md](HANDOFF.md) — especially §6 (business rules), §15 (2026-12-25 decisions), and §16 (2026-12-31 complete cafe solution decisions). Where later approved decisions differ from earlier sections, **the later approved decisions apply**.
> **Companion docs:** [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md) · [FEATURE_PARITY.md](FEATURE_PARITY.md) · [CUSTOMER_INSIGHTS.md](CUSTOMER_INSIGHTS.md)

---

## 1. Product Summary & Guiding Constraints

- **Product:** `.ZIP` — cafe management, ordering, and customer intelligence platform for independent cafes in India (initial market: Bhopal; first demo cafe: **One Bite**).
- **Team & audience:** Two-person startup serving busy, non-technical cafe owners, baristas working fast during rush hour, and walk-in/regular customers.
- **No customer app download:** Customers interact exclusively through mobile web, table QR codes, and WhatsApp.
- **Multi-cafe from day one:** `.ZIP` is built for **any independent cafe** (One Bite is only the demo and first trial site). Every business record belongs to a cafe (`cafe_id`). Hardware, tax/GST, payment rules, operating hours, invoice series prefix, and thresholds are **per-cafe or per-device settings** — never hardcoded to any single cafe.
- **Core rule:** Backend and functional reliability first. Plain test screens are built right after ordering, pre-arrival, and kitchen backend work (D-07). Visual polish and branding come last.

---

## 2. Founder-Approved Decisions (`HANDOFF.md` §15 + Review Updates)

| ID | Decision (2026-12-25) |
|---|---|
| **D-01** | Delivery orders are in scope and require staff acceptance. |
| **D-02** | Full feature parity with Petpooja, plus pre-arrival ordering and customer intelligence. Build is staged; nothing is dropped. |
| **D-03** | Customers browse without login and verify through WhatsApp when ordering (applies to self-service ordering; counter walk-ins stay optional 1-tap phone). |
| **D-04** | Pay at pickup is a per-cafe setting. Existing acceptance and unpaid-order rules apply. |
| **D-05** | Arrival is a 5-minute window. Live location is optional and only while the page is open. Include an **"I've arrived"** button. No reliance on background GPS. **Stage 1:** live location only shows staff that the customer is approaching; it does **not** change preparation time. |
| **D-06** | Counter billing and kitchen ticket printing work offline on the billing device and sync without duplicates. Offline bills use the last synced menu and price version; the server checks on sync and flags mismatches. Online ordering pauses while the cafe is offline. |
| **D-07** | Plain test screens are built after ordering, pre-arrival, and kitchen backend work. |
| **D-08** | **No `QUEUED` status.** Accepted orders due now move automatically to **`PREPARING`** (staff-facing label: **"Make now"**). Scheduled orders wait in **`NOT_YET`** and move automatically to `PREPARING` when due (or on `"I've arrived"`). The kitchen's **only routine tap** is **`READY`**. Customers can cancel only before `PREPARING`. |
| **D-09** | **60-second cafe device acknowledgement:** An online order is **"confirmed"** only after the cafe's device acknowledges receiving it. If it does not acknowledge within **60 seconds**, the order expires (`EXPIRED`) and the customer is notified. |
| **D-10** | **Manager no-show resolution & `READY` cancellation guard:** Managers/Owners can **settle** (`PAID`) or **waive** (`WAIVED`) an unpaid no-show with mandatory reason and immutable audit log. Only Manager/Owner can cancel a `READY` order. |
| **D-11** | **Customer segments (check order):** **`Regular`** (4+ visits in last 30 days, configurable) → **`New`** (first-ever visit in the period) → **`Returning`** (everyone else). Orders by the same customer within **60 minutes** (or same table session) count as **1 visit**. |
| **D-12** *(2026-12-31)* | **Complete cafe solution — nothing dropped:** Keep every existing planned feature (full Petpooja parity, pre-arrival ordering, delivery, WhatsApp `"Hi"` menu link & table QR, offline billing, printing, and Customer Insights dashboard) AND add: (1) Owner dashboard, (2) waiter phone ordering straight to kitchen, (3) manual **Card** payments alongside Cash & UPI with day-end split by method, (4) live stock with low-stock warnings, (5) expenses with categories, (6) vendor bills (paid & pending), (7) staff attendance/shifts/salary, (8) monthly report (best sellers, where money went, profit), and (9) separate logins for **Owner, Manager, Cashier, and Kitchen** (keeping existing `OWNER`, `MANAGER`, and `BARISTA_STAFF` roles working). |
| **D-13** *(2026-12-31)* | **Proposed delivery sequence:** **(a)** Card payment, Owner dashboard & sales report → **(b)** Expenses & vendor bills → **(c)** Offline billing, printing, GST, hosting & real WhatsApp (incl. `"Hi"` menu link) → **(d)** Live stock, staff attendance/shifts/salary & extra logins → then the rest of the plan. |
| **D-14** *(2026-12-31, implemented in `add90c6`)* | **Channel & device separation:** Staff-created table orders use **`DINE_IN`**; **`TABLE_QR`** is strictly for customer QR orders. Staff orders/screens use **physical devices only** (never the virtual `WB` web-order device). |

---

## 3. User Roles & Permissions

All staff roles are **scoped to specific authorized cafe(s)** (`cafe_id`). A user assigned to Cafe A can never read or modify Cafe B's data.

> **Planned additive logins (D-12, Phase (d) — NOT yet implemented):** Current code implements **`OWNER`**, **`MANAGER`**, and **`BARISTA_STAFF`**. Separate logins for **`Cashier`** and **`Kitchen`** will be added alongside them so existing staff roles continue working without breaking changes.

| Role | Can Do | Cannot Do |
|---|---|---|
| **Cashier** *(planned — Phase (d), additive)* | Dedicated counter/billing login: create counter & dine-in bills, take Cash/UPI/Card payments, print bills & KOTs, view Orders queue & unpaid table bills, apply discounts within staff cap. | Change UPI/settings/menu base prices; issue staff password resets; cancel `READY` orders or waive no-shows unless granted; view owner P&L, expenses, vendor bills, or salary data. |
| **Kitchen** *(planned — Phase (d), additive)* | Dedicated kitchen display login: view live kitchen queue (`New order`, `Needs approval`, `Not yet`, `Preparing`, `Ready`), mark items `Ready`, see cancelled/adjusted items and approaching notes, send automatic device heartbeat. | Take payments, print customer invoices, issue discounts/waives/refunds, view sales/profit/expenses/vendor bills, edit menu prices, or manage staff. |
| **Customer** *(no login to browse; WhatsApp-verified when placing self-service orders)* | Browse cafe menu & availability without login; customise items; place takeaway, table QR, pre-arrival, and direct delivery orders (after WhatsApp verification); choose a 5-minute arrival window; optionally share foreground live location while page is open; tap **"I've arrived"**; view **only their own** orders and status; cancel **only before `PREPARING`** (`PENDING_ACK`, `PENDING_ACCEPTANCE`, `NOT_YET`); submit <15-second feedback; manage marketing consent & request data deletion. | See other customers' orders, phone numbers, or data; submit trusted prices/totals; accept/reject orders; mark payments paid; change kitchen statuses; cancel once `PREPARING` starts; view cafe reports or staff screens; bypass unpaid-order block. |
| **Barista / Staff** *(tablet or browser; scoped to assigned cafe)* | View incoming orders & kitchen queue (**`Not yet`**, **`Make now` [`PREPARING`]**, one-tap **`Ready`**); mark `Completed` / handed over; accept or reject `PENDING_ACCEPTANCE` orders (suspicious table QR, first-time customer, delivery) — *within manager-granted rights*; punch counter walk-in orders (including offline + KOT print); verify manual UPI payments and record Cash/UPI paid; apply discounts **only up to `max_staff_discount_bps`** (default `0%` = disabled; mandatory reason + audit log); capture optional customer phone on counter bill; flag/resolve basic stock-outs (if granted). | Access other cafes; cancel a **`READY`** order; **waive** an unpaid no-show; exceed discount cap; change cafe settings, operating hours, tax/GST setup, or pay-at-pickup toggle; edit staff roles or view sensitive financial/P&L reports; export customer phone lists or send marketing offers; delete settled bills/audit logs; edit menu base prices. |
| **Manager** *(scoped to assigned cafe/branch)* | Everything Barista/Staff can do, **plus:** cancel **`PREPARING` / `READY` / `OUT_FOR_DELIVERY`** orders with mandatory reason & audit log; apply discounts up to **`max_manager_discount_bps` / `max_manager_discount_paise`** (defaults: 15% / ₹500; mandatory reason + audit log); **settle** or **waive** unpaid no-shows (reason + audit log); record manual refunds (`REFUND_PENDING` → `REFUNDED`); manage day-to-day menu & availability, tables/QR codes, inventory updates; review/acknowledge offline price-mismatch flags; perform **day-end closing**; view authorized customer phone numbers (for operational follow-up) and cafe operational/sales/customer reports; manage non-owner staff schedules/basic rights (if granted by Owner). | Change **UPI ID or payee name** (Owner only); exceed Manager discount caps; issue staff password reset tokens (Owner only); change ownership, delete the cafe, access billing/subscription plans, view or edit another cafe unless explicitly assigned, override Owner-only permissions, send unconsented marketing messages, alter audit logs. |
| **Owner** *(scoped to own cafe(s))* | Full control over their authorized cafe(s): cafe profile, operating hours, pay-at-pickup toggle, GST/tax settings, **UPI ID & payee name** (mandatory audit log on change), staff accounts, **one-time staff password resets** & role permissions, menu & pricing versions, tables, inventory, **unrestricted discounts** (up to subtotal; mandatory reason + audit log), refunds, settle/waive unpaid no-shows, offline sync mismatch resolution, day-end closing, payment reconciliation, customer records & authorized phone access, manual WhatsApp offers (to consented customers only), all sales reports, customer intelligence dashboard & evidence-backed action recommendations. | Access any cafe they do not own; alter immutable audit logs; view customer PII for unconsented purposes; bypass server-side price/validation rules. |

---

## 4. Core Order Workflows

Every self-service order flow (Takeaway, Table QR, Pre-Arrival, Delivery) validates **server-side pricing** (BR-09), checks **idempotency key** against bad Wi-Fi retries (BR-08), checks **cafe online status** (BR-19 — pauses online ordering while cafe is offline), checks **WhatsApp verification** (BR-15), checks **unsettled unpaid-order block** (BR-06, Section 5.3), and waits up to **60 seconds for cafe device acknowledgement** before marking the order **"confirmed"** (D-09 / BR-21).

### 4.1 Takeaway Order (Mobile Web)
1. **Browse (no login):** Customer opens cafe mobile web menu, selects items, variants, and add-ons.
2. **Pause check:** If the cafe is marked offline (D-06), checkout is blocked with *"Cafe is temporarily offline for online orders."*
3. **Verify & consent:** Customer verifies phone via WhatsApp (D-03). Separate unchecked opt-in shown for marketing offers (never bundled).
4. **Place & 60s cafe device ACK (D-09):** Server checks idempotency key, calculates authoritative prices/taxes, checks blocking unpaid orders (BR-06), and creates order in **`PENDING_ACK`** (*"Sending to cafe..."*).
   - If the cafe's device **does not acknowledge within 60 seconds** → order transitions to **`EXPIRED`**, customer is notified immediately (*"Cafe didn't confirm in time — please retry or order at the counter"*), and any claimed/paid payment flags `REFUND_PENDING`.
   - Once **acknowledged** → order is **confirmed** (`confirmed_at` stamped) and routed automatically:
     - **First-time customer** (BR-05) OR **pay-at-pickup = OFF** (awaiting manual UPI verification, `PENDING_VERIFICATION`) → **`PENDING_ACCEPTANCE`**.
     - Otherwise (**returning customer, pay-at-pickup = ON**) → **`PREPARING`** immediately (staff label: **"Make now"**; payment = `UNPAID`).
5. **Payment:** Customer pays via cafe's UPI QR (or cash at counter if pay-at-pickup ON). Staff verify UPI and mark payment `PAID` (BR-02, BR-03).
6. **Kitchen & pickup:** Kitchen sees order under **"Make now"** (`PREPARING`) and presses its single routine tap: **`Ready`**. Customer tracks status on web/WhatsApp and picks up → **`COMPLETED`**.
7. **Cancellation & failures:**
   - Customer may cancel **only before `PREPARING`** (`PENDING_ACK`, `PENDING_ACCEPTANCE`, `NOT_YET`) → `CANCELLED` (unpaid payment becomes `VOIDED`).
   - Once `PREPARING` starts (including accepted due-now orders!), customer self-cancellation is blocked; only Manager/Owner may cancel/refund with reason.
   - Duplicate Wi-Fi retry returns the existing order (no duplicate created).
   - If WhatsApp verification fails/unavailable → customer is directed to order at the counter (OQ-02).
   - If item becomes out of stock after placing → staff reject/cancel with reason `out_of_stock` and record refund if already paid.

### 4.2 Table QR Order (Dine-In)
1. **Scan & browse (no login):** Customer scans table-specific QR code, opening the menu tagged with `table_id` (and active `table_session_id`).
2. **Verify & place:** Customer customises items, verifies via WhatsApp (D-03). Server validates prices, idempotency key, cafe online status, and enters **`PENDING_ACK`** (60s device ACK window).
3. **Device ACK & acceptance check:**
   - No ACK within 60s → **`EXPIRED`**, customer notified.
   - Once ACKed: if **suspicious** (BR-04 — e.g., `>= 3` simultaneous unpaid orders within 15 min or value > ₹2,000, configurable) OR **first-time customer** (BR-05) → holds in **`PENDING_ACCEPTANCE`** (never silently auto-blocked).
   - Otherwise → enters **`PREPARING`** automatically (staff label: **"Make now"**).
4. **Kitchen & serving:** Kitchen taps **`Ready`**. Staff serve at table → **`COMPLETED`**.
5. **Payment & single session bill:** All active (non-cancelled/non-rejected/non-expired) orders in a `table_session` roll up into **one consolidated bill, one invoice, and session-level `payments`** (supporting Cash + UPI splits). Counter and online orders keep **one invoice each**. Staff verify UPI and mark `PAID`.
6. **Cancellation & failures:**
   - Customer can cancel **only before `PREPARING`**.
   - Multiple orders from the same customer within **60 minutes** (or same `table_session_id`) group as **1 visit**.
   - Suspicious order rejected by staff → `REJECTED` with reason logged; refund recorded if pre-paid.

### 4.3 Pre-Arrival Order (Main Differentiator)
1. **Browse & select arrival window:** Customer opens mobile web (no login), builds order (often repeating usual items), and selects a **5-minute arrival window** (e.g., `10:15–10:20`). Generally for walking customers within ~10 minutes.
2. **Optional live location (D-05):** Customer may opt in to share **foreground live location while the page stays open** (browser prompt; discarded after completion; never relies on background GPS). **In Stage 1, live location only displays an *"Approaching"* indicator to staff — it does NOT change the scheduled preparation time.**
3. **Verify & unpaid check:** Customer verifies via WhatsApp (D-03). Server checks blocking unpaid orders (BR-06, Section 5.3) — blocked until settled or waived by a Manager/Owner.
4. **Place & 60s device ACK (D-09):** Order starts in **`PENDING_ACK`**. If no ACK in 60s → **`EXPIRED`**, customer notified.
5. **Confirmed routing:**
   - If **first-time customer** (BR-05) OR **pay-at-pickup = OFF** (awaiting manual UPI verification) → **`PENDING_ACCEPTANCE`**.
   - Else if due now (`scheduled_prep_at <= now`) → **`PREPARING`** (**"Make now"**).
   - Else → **`NOT_YET`** (scheduled strictly from `arrival_window_start - item_max_prep_time - cafe_prep_buffer_min`; OQ-11).
6. **Automatic trigger & `"I've arrived"` (D-05, D-08):**
   - Scheduler automatically moves **`NOT_YET` → `PREPARING`** (**"Make now"**) when `scheduled_prep_at` arrives — no staff "Start" tap required.
   - Customer can tap **"I've arrived"** at any time — immediately highlights *Arrived* and promotes `NOT_YET` → `PREPARING` (**"Make now"**).
7. **Preparation & pickup:** Kitchen's single routine tap is **`Ready`**. Customer collects, pays if `UNPAID`, staff verify UPI/cash → `PAID`, order → **`COMPLETED`**.
8. **Cancellation & failures:**
   - Customer can cancel **only before `PREPARING`** (`PENDING_ACK`, `PENDING_ACCEPTANCE`, `NOT_YET`).
   - Closing page / denying live location works identically using the 5-minute window and **"I've arrived"** button.
   - **No-show handling (D-10):** After grace window (default 30 min past window end; OQ-05), **Manager/Owner only** may cancel a `READY` order (`CANCELLED` with reason `unpaid_timeout` / no-show). If `UNPAID`, it remains blocking for BR-06 until a **Manager/Owner settles (`PAID`) or waives (`WAIVED`)** it with mandatory reason and audit log.

### 4.4 Direct Delivery Order (D-01)
1. **Browse & enter delivery details:** Customer browses without login, selects items, enters delivery address & landmark (no third-party aggregator required in Stage 1).
2. **Pause, verification & unpaid check:** Blocked if cafe is offline (D-06). Customer verifies phone via WhatsApp (D-03). Server validates prices, taxes, delivery fee, idempotency key, and blocking unpaid orders (BR-06).
3. **60s device ACK & mandatory staff acceptance (D-01, D-09, BR-05):**
   - Starts in **`PENDING_ACK`**; expires after 60s if cafe device doesn't ACK (`EXPIRED`).
   - Once ACKed, **every** delivery order enters **`PENDING_ACCEPTANCE`** — never goes straight to the kitchen.
4. **Staff review:** Staff check delivery feasibility/distance, item availability, and payment status (if prepaid UPI, verify manually → `PAID`). On **Accept**:
   - If due now → **`PREPARING`** (**"Make now"**).
   - If scheduled for later → **`NOT_YET`** (auto-moves to `PREPARING` when due).
   - Or **Reject** → `REJECTED` with reason.
   - Acceptance SLA warning at 5 min; auto-expire/cancel after 10 min untouched (OQ-03).
5. **Kitchen & fulfillment:** Kitchen's single routine tap is **`Ready`**. Staff dispatch (`OUT_FOR_DELIVERY` optional sub-step) → **`COMPLETED`** on delivery confirmation.
6. **Cancellation & failures:**
   - Customer can cancel **only before `PREPARING`**.
   - Staff reject (out of delivery zone, no rider, out of stock, unverified payment) → `REJECTED` with reason; `REFUND_PENDING` if pre-paid.
   - *Note:* Third-party fleet/aggregator integrations (Swiggy, Zomato, ONDC, Shadowfax) are Stage 4, blocked pending partner approvals.

### 4.5 Counter / Walk-In Order (POS — Online & Offline)
1. **Online counter order:**
   - Barista selects items on POS (optional non-blocking `+91` phone field for WhatsApp bill/reorder; skipped in 1 tap so queues never slow down).
   - Server calculates authoritative price/tax. Because the order originates on the cafe's own billing device, it is **implicitly acknowledged immediately** (skips `PENDING_ACK`).
   - Customer pays Cash or cafe UPI QR. Staff verify UPI / take cash and mark `PAID`.
   - Kitchen ticket prints (KOT) and order enters **`PREPARING`** (**"Make now"**) → one-tap **`Ready`** → **`COMPLETED`**.
   - Printed receipt includes a small **Receipt QR token** (valid 48h; OQ-09) for optional retroactive linking & <15-second feedback.
2. **Offline counter order, PIN unlock & KOT printing (D-06):**
   - When internet drops (per-cafe heartbeat timeout, default 60s, or manual offline toggle; OQ-04), online customer ordering pauses automatically.
   - A **previously signed-in billing device** can be unlocked offline using an authorized **staff PIN** (expiry, lockout, and reconnect revocation rules defined in [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md) §4.2).
   - Barista continues taking counter orders and printing **KOT tickets locally** using the **last synced menu and price version** (`menu_version_id`) and a **per-device, per-financial-year consecutive invoice series**. Each offline bill carries a client-generated **idempotency key**.
   - POS requests persistent browser storage, always shows the **unsynced bill count**, and **warns before logout** if unsynced bills remain.
   - Offline phone capture (if entered) saves locally; no WhatsApp messages fire until back online.
   - Offline payment modes: Cash and cafe UPI (locally verified or `PENDING_VERIFICATION`; OQ-12).
3. **Reconnect & idempotent sync (D-06):**
   - Device replays queued offline bills to the server.
   - Server deduplicates via idempotency key (zero duplicate orders/bills).
   - Server checks each bill's `menu_version_id` and item prices against expected server version. Mismatched bills **are still saved** (never lose real cash receipts) and **flagged for Manager/Owner review & acknowledgement** before day-end close.
   - Once synced and healthy, cafe returns online and online ordering resumes.
4. **Cancellation & failures:**
   - `PREPARING` or `READY` cancellations require **Manager/Owner** + mandatory reason + audit log + refund record if `PAID`.
   - Thermal printer failure: order still saves in POS/kitchen queue screen with retry-print button.

---

## 5. Order Statuses & Payment Statuses *(Kept Strictly Separate)*

**Never combine order progress and payment state into one status field.** An order can be `COMPLETED` while `UNPAID`, or `CANCELLED`/`EXPIRED` while `PAID` (requiring `REFUND_PENDING` → `REFUNDED`).

### 5.1 Order Statuses & Allowed Transitions

*(Note: **`QUEUED` has been removed** per D-08. Accepted orders due now go directly to `PREPARING`, displayed to kitchen staff as **"Make now"**.)*

| Order Status | Staff UI Label | Meaning |
|---|---|---|
| `PENDING_ACK` | *(internal / "Incoming...")* | Self-service online order waiting up to **60 seconds** for the cafe device to acknowledge receipt. **Not yet confirmed.** |
| `EXPIRED` | `Expired (no ack)` | Cafe device did not acknowledge within 60s (or unaccepted delivery SLA expired). Terminal. |
| `PENDING_ACCEPTANCE` | `Needs approval` | Confirmed order waiting for staff acceptance (suspicious table QR, first-time customer, all delivery orders, or pay-at-pickup OFF awaiting manual UPI verification). |
| `NOT_YET` | **`Not yet`** | Confirmed scheduled order (primarily pre-arrival) waiting for its auto-prep trigger time or `"I've arrived"`. |
| `PREPARING` | **`Make now`** | Active kitchen queue order. Auto-entered when due now or when `NOT_YET` reaches `scheduled_prep_at` / `"I've arrived"`. **Customer can no longer self-cancel.** |
| `READY` | **`Ready`** | Kitchen pressed its single routine tap: **`Ready`**. Waiting for pickup, table service, or dispatch. |
| `OUT_FOR_DELIVERY` | `Out for delivery` | *(Delivery only, optional)* Handed to rider/staff for delivery. |
| `COMPLETED` | `Completed` | Handed to customer / served / delivered. Terminal for fulfillment. |
| `CANCELLED` | `Cancelled` | Cancelled before completion. Terminal. |
| `REJECTED` | `Rejected` | Declined by staff while in `PENDING_ACCEPTANCE`. Terminal. |

| From | To | Who Can Trigger | Guard / Condition |
|---|---|---|---|
| *(new — online)* | `PENDING_ACK` | System (on submit) | Self-service web/QR/pre-arrival/delivery order; starts 60s ACK timer. |
| *(new — counter)* | `PREPARING` | Barista / Staff / Manager / Owner | Walk-in counter POS order (implicitly acknowledged by cafe device). |
| `PENDING_ACK` | `PENDING_ACCEPTANCE` | System (on cafe device ACK) | Stamps `confirmed_at`; first-time customer, suspicious table QR, all delivery orders, or pay-at-pickup OFF awaiting UPI verification. |
| `PENDING_ACK` | `NOT_YET` | System (on cafe device ACK) | Stamps `confirmed_at`; returning pre-arrival order with `scheduled_prep_at > now` and payment rule satisfied. |
| `PENDING_ACK` | `PREPARING` | System (on cafe device ACK) | Stamps `confirmed_at`; immediate returning takeaway/QR order due now and payment rule satisfied. |
| `PENDING_ACK` | `EXPIRED` | System (60s timer) | Cafe device did not acknowledge within **60 seconds**; notifies customer; flags `REFUND_PENDING` if any payment captured. |
| `PENDING_ACK` | `CANCELLED` | Customer *(own order)* | Before ACK / prep begins. |
| `PENDING_ACCEPTANCE` | `NOT_YET` | Barista / Staff / Manager / Owner | Accepted scheduled order whose `scheduled_prep_at > now`. |
| `PENDING_ACCEPTANCE` | `PREPARING` | Barista / Staff / Manager / Owner | Accepted order due now (**"Make now"**). |
| `PENDING_ACCEPTANCE` | `REJECTED` | Barista / Staff / Manager / Owner | Mandatory rejection reason (`out_of_stock`, `delivery_unavailable`, `staff_rejected`, `unpaid_timeout`). |
| `PENDING_ACCEPTANCE` | `EXPIRED` | System (acceptance SLA timer) | Unactioned delivery order hits SLA timeout (default 10 min; OQ-03). |
| `PENDING_ACCEPTANCE` | `CANCELLED` | Customer *(own order)* / Manager / Owner | Before `PREPARING` begins (BR-07). |
| `NOT_YET` | `PREPARING` | System (scheduler) / Customer (`"I've arrived"`) / Staff | Auto-moves at `scheduled_prep_at`, or immediately when customer taps `"I've arrived"`, or manual early start. |
| `NOT_YET` | `CANCELLED` | Customer *(own order)* / Manager / Owner | Before `PREPARING` begins (BR-07). |
| `PREPARING` | `READY` | Barista / Staff / Manager / Owner | Kitchen's **single routine tap: `Ready`**. |
| `PREPARING` | `CANCELLED` | Manager / Owner **only** | Exception only; mandatory reason + audit log. |
| `READY` | `OUT_FOR_DELIVERY` | Barista / Staff / Manager / Owner | Delivery orders only. |
| `READY` | `COMPLETED` | Barista / Staff / Manager / Owner | Picked up / served at table. |
| `READY` | `CANCELLED` | **Manager / Owner only** | No-show (`unpaid_timeout`) or spoilage exception; mandatory reason + audit log. *(Barista/Staff cannot cancel `READY` orders.)* |
| `OUT_FOR_DELIVERY` | `COMPLETED` | Barista / Staff / Manager / Owner | Confirmed delivered. |
| `OUT_FOR_DELIVERY` | `CANCELLED` | Manager / Owner **only** | Failed delivery; mandatory reason + audit log. |

### 4.6 Waiter Phone Ordering *(Planned — D-12; NOT yet implemented)*
1. Staff/waiter opens the mobile-friendly waiter ordering screen on a phone/tablet signed in with a staff account (linked to a physical cafe device or table-service role).
2. Selects a table (or opens a free table), taps items/modifiers, and submits.
3. Order saves under **`DINE_IN`** on the table's open `table_session` and appears **straight on the kitchen screen** (with incremental KOT printing for only new items), skipping customer WhatsApp OTP and `PENDING_ACK`.
4. Runs into the same single consolidated table bill, pre-bill item adjustment rules, and `Free → Running → Bill printed → Paid` flow.

### 4.7 WhatsApp `"Hi"` Menu Link & Table QR Entry *(Planned — Phase (c); NOT yet implemented)*
1. Customer sends `"Hi"` (or similar greeting) to the cafe's WhatsApp Business number *(requires Meta WhatsApp Business API / BSP approval)*.
2. Cafe bot replies immediately with a mobile-web menu link (zero app download, browse without login) — complementing physical **table QR** codes and pre-arrival ordering.
3. Ordering still follows standard WhatsApp verification (BR-15), 60s cafe device ACK (BR-21), and offline-pause (BR-19) rules.

### 5.2 Payment Statuses & Allowed Transitions

**Payment methods:**
- **Currently built in code:** `CASH`, `UPI` *(cafe's own QR; manual staff verification — automatic gateway confirmation is NOT implemented)*.
- **Planned in Phase (a) (D-12 — NOT yet implemented):** **`CARD`** *(manual recording when paid on the cafe's card machine; automatic EDC/payment-gateway integration remains Stage 2)*. Day-end closing will split expected totals across **`Cash`**, **`UPI`**, and **`Card`**.

| Payment Status | Meaning |
|---|---|
| `UNPAID` | No payment received or claimed yet (e.g., pay-at-pickup order, counter bill before payment, unsettled no-show). |
| `PENDING_VERIFICATION` | Customer indicates they paid via cafe UPI QR (optional UTR/last 4 digits); waiting for staff verification. |
| `PAID` | Verified `PAID` payments sum to **`>= total_paise`** (or `total_paise == 0`). |
| `PARTIALLY_PAID` | **Split payment in progress:** verified `PAID` payments sum to **`> 0` and `< total_paise`**. **Still unsettled!** |
| `FAILED` | Staff could not verify payment / payment did not arrive (and no active paid/pending amount remains). |
| `VOIDED` | Unpaid order was cancelled before preparation, rejected, or expired — nothing is owed. |
| `WAIVED` | Manager/Owner formally forgave the remaining unsettled balance of an unpaid/partially-paid no-show (mandatory reason & audit log). |
| `REFUND_PENDING` | Paid/partially-paid order was cancelled/rejected/expired; manual refund owed to customer. |
| `REFUNDED` | Total refunded amount covers total verified paid amount; recorded by Manager/Owner with reference & reason. |

> **Split payments:** Multiple `payments` rows may exist for one order (e.g., ₹100 Cash + ₹120 UPI on a ₹220 bill). `orders.payment_status` is **derived atomically** inside each payment/refund transaction using the exact precedence rule in [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) §4.5 — an order becomes `PAID` **only** when verified `PAID` payments cover `total_paise`.

| From | To | Who Can Trigger | Guard / Condition |
|---|---|---|---|
| *(new)* | `UNPAID` | System | Order created without verified payment. |
| `UNPAID` | `PENDING_VERIFICATION` | Customer *(own order)* / Staff | Customer claims UPI transfer completed. |
| `UNPAID` | `PAID` | Barista / Staff / Manager / Owner | Cash received or UPI verified directly (BR-02); also used by Manager/Owner to **settle** an old unpaid no-show (mandatory reason + audit log). |
| `UNPAID` | `VOIDED` | System | Order became `CANCELLED` before `PREPARING`, `REJECTED`, or `EXPIRED` with no goods made/owed. |
| `UNPAID` | `WAIVED` | **Manager / Owner only** | Forgives an unpaid no-show / unsettled order; **mandatory reason + immutable audit log** (D-10). |
| `PENDING_VERIFICATION` | `PAID` | Barista / Staff / Manager / Owner | Staff confirms payment received in cafe UPI/bank app. |
| `PENDING_VERIFICATION` | `FAILED` | Barista / Staff / Manager / Owner | Transfer not received; note/reason logged. |
| `FAILED` | `PENDING_VERIFICATION` / `PAID` | Customer / Staff | Customer retries payment and staff verifies. |
| `FAILED` | `VOIDED` | System | Order cancelled pre-prep / rejected / expired with no goods made. |
| `FAILED` | `WAIVED` | **Manager / Owner only** | Forgives an unsettled balance; mandatory reason + immutable audit log. |
| `PARTIALLY_PAID` | `PAID` | Barista / Staff / Manager / Owner | Additional split payment(s) bring verified `PAID` sum to `total_paise`. |
| `PARTIALLY_PAID` | `WAIVED` | **Manager / Owner only** | Forgives remaining unpaid balance; mandatory reason + immutable audit log (D-10). |
| `PARTIALLY_PAID` | `REFUND_PENDING` | System (on cancel/reject/expire) / Manager / Owner | Paid portion must be refunded when order is cancelled/rejected/expired. |
| `PAID` | `REFUND_PENDING` | System (on cancel/reject/expire) / Manager / Owner | Automatically flagged when a `PAID` order becomes `CANCELLED`, `REJECTED`, or `EXPIRED`. |
| `REFUND_PENDING` | `REFUNDED` | **Manager / Owner only** | Refund completed manually; amount, mode, reason & timestamp logged in audit trail. |

### 5.3 Which Payment States Block New Advance Orders (BR-06)

New **advance orders** (pre-arrival, takeaway, direct delivery) are **blocked** when the verified customer has **any prior order** at this cafe matching:

- **Blocking (unsettled owed balance):**
  - `payment_status IN ('UNPAID', 'PARTIALLY_PAID', 'FAILED')` **AND** `order_status IN ('COMPLETED', 'CANCELLED', 'OUT_FOR_DELIVERY')` where goods were prepared/dispatched (specifically: `COMPLETED` unpaid/partial, `READY` → `CANCELLED` no-show/`unpaid_timeout`, or `PREPARING`/`OUT_FOR_DELIVERY` → `CANCELLED` without waiver).
- **Non-blocking:**
  - `PAID`
  - `WAIVED` *(remaining balance cleared by Manager/Owner with reason + audit log)*
  - `VOIDED` *(pre-prep customer cancel, staff reject, or 60s device-ACK `EXPIRED` — nothing owed)*
  - `REFUND_PENDING`, `REFUNDED` *(cafe owes customer, not vice versa)*
  - Active in-flight orders currently being prepared/served (though `>= 3` simultaneous unpaid orders trigger `BR-04` suspicious review!)

### 5.4 Day-End Closing Workflow *(Manager / Owner)*
1. Staff/Manager opens **Day-End Close** for the cafe's local `business_date`.
2. System checks and displays:
   - **Expected Cash & UPI** (sum of verified `PAID` payments minus `REFUNDED` amounts for the day).
   - **Unsynced offline bills** reported by active billing devices (block normal close until `0`).
   - **Unacknowledged `price_mismatch_flags`** from offline sync (block normal close until `0`).
   - **Unverified `PENDING_VERIFICATION` payments**, **open orders**, & **unsettled table sessions**.
3. Manager/Owner enters **counted cash** → system computes `cash_variance_paise = counted_cash_paise - expected_cash_paise`.
4. **Close rule:** Normal close succeeds when unsynced bills = `0` and unacknowledged mismatches = `0`. If any warning remains (e.g., broken offline device), **only Manager/Owner may override close with a mandatory `override_reason`**, written to `audit_logs`.
5. Once closed, `day_end_closings.status = 'CLOSED'` freezes that day's reconciliation snapshot (reopen requires Owner + audit log).

### 5.5 Discounts Policy
- **Types:** `FLAT_PAISE` or `PERCENT_BPS` (order-level for counter/online; session-level for table sessions).
- **Who & limits (per-cafe configurable):**
  - **Barista / Staff:** `max_staff_discount_bps` (default **`0%`** = disabled unless Owner enables).
  - **Manager:** up to `max_manager_discount_bps` (**default 15%**) and `max_manager_discount_paise` (**default ₹500**).
  - **Owner:** up to subtotal (unrestricted).
- **Mandatory reason & audit:** `discount_reason` is required whenever `discount_paise > 0` (enforced by DB `CHECK` and Zod), writing an immutable `audit_logs` entry (`order.discount_applied` / `session.discount_applied`).
- **Tax effect *(UNCONFIRMED — CA to confirm under `OQ-06`)*:** Placeholder assumes discount is applied **before GST** (reduces taxable value). Confirm invoice-level GST Section 15(3) handling with each cafe's accountant before enabling `tax_enabled`.
- **Offline behavior:** Device caches staff discount limits from last online sync. Offline bills store `{ discountType, discountValue, discountReason, appliedByUserId }`. On reconnect sync, bills exceeding the user's limit are **still saved** (never lose real cash collected) and flagged as `DISCOUNT_LIMIT_EXCEEDED` in `price_mismatch_flags` for Manager/Owner audit.

---

## 6. Business & Operational Rules (`BR-01` – `BR-22`)

### From `docs/HANDOFF.md` §6 (Original Rules)
| ID | Rule | Source |
|---|---|---|
| **BR-01** | Customers pay using the cafe's own UPI QR or cash. | `HANDOFF.md` §6 |
| **BR-02** | Staff verify UPI payments and mark orders paid. | `HANDOFF.md` §6 |
| **BR-03** | Automatic payment confirmation is not currently implemented. | `HANDOFF.md` §6 |
| **BR-04** | Suspicious table orders wait for staff acceptance rather than being automatically blocked. | `HANDOFF.md` §6 |
| **BR-05** | First-time customer orders and all delivery orders require staff acceptance. | `HANDOFF.md` §6, §15.1 |
| **BR-06** | Customers with unsettled unpaid orders (Section 5.3) cannot place new advance orders until settled (`PAID`) or waived (`WAIVED`) by Manager/Owner. | `HANDOFF.md` §6, D-10 |
| **BR-07** | Customers can cancel only before `PREPARING` begins. | `HANDOFF.md` §6, D-08 |
| **BR-08** | Duplicate requests caused by bad Wi-Fi (or offline replays) must not create duplicate orders. | `HANDOFF.md` §6, §15.6 |
| **BR-09** | Prices must always be calculated and validated on the server (never trust client-submitted prices). | `HANDOFF.md` §6 |
| **BR-10** | Customers can see only their own orders. | `HANDOFF.md` §6 |
| **BR-11** | Customer phone numbers are accessible only to authorised staff. | `HANDOFF.md` §6 |
| **BR-12** | Customer-entered text must be escaped before display (XSS protection). | `HANDOFF.md` §6 |
| **BR-13** | Offers are initially sent manually by the owner through WhatsApp, only to customers who have consented. | `HANDOFF.md` §6 |

### From `docs/HANDOFF.md` §15 & Approved Review Updates
| ID | Rule | Source |
|---|---|---|
| **BR-14** | Direct delivery orders are in scope and always require staff acceptance before preparation. | `HANDOFF.md` §15.1 |
| **BR-15** | Customers browse without login and verify through WhatsApp when placing self-service orders. | `HANDOFF.md` §15.3 |
| **BR-16** | Pay at pickup is a per-cafe setting; BR-04, BR-05, and BR-06 still apply regardless of setting. | `HANDOFF.md` §15.4 |
| **BR-17** | Pre-arrival uses a 5-minute arrival window, optional foreground live location only while the page is open, and an **"I've arrived"** button. Never depend on background GPS. **Stage 1:** live location only shows staff that a customer is approaching; it does **not** change preparation time. | `HANDOFF.md` §15.5 |
| **BR-18** | Counter billing and KOT printing work offline on the billing device using the last synced menu/price version, then sync idempotently. Server checks menu/price versions on sync and flags mismatches. | `HANDOFF.md` §15.6 |
| **BR-19** | Online customer ordering pauses automatically while the cafe is offline. | `HANDOFF.md` §15.6 |
| **BR-20** | Customer segments are mutually exclusive per cafe, evaluated in exact order: **`Regular`** (`>= 4` visits in last 30 days, configurable) → **`New`** (first-ever visit in period) → **`Returning`** (everyone else). Orders by the same customer within **60 minutes** (or same table session) count as **1 visit**. | D-11, `CUSTOMER_INSIGHTS.md` §2 |
| **BR-21** | An online order is **confirmed** only after the cafe's device acknowledges receipt. If no ACK arrives within **60 seconds**, the order expires (`EXPIRED`) and the customer is notified. | D-09 |
| **BR-22** | Only **Manager/Owner** may cancel a `READY` order or **settle/waive** an unpaid no-show (mandatory reason + immutable audit log). No `QUEUED` status exists; accepted orders due now move automatically to `PREPARING` (**"Make now"**). | D-08, D-10 |

---

## 7. Data Capture Requirements (Synced from `CUSTOMER_INSIGHTS.md` §7)

1. **Counter optional phone field** — non-blocking, skipped in 1 tap; stored as `unverified_counter` until WhatsApp-verified.
2. **Receipt QR token** — printed on counter bills to allow retroactive order linking and feedback with zero cashier effort (valid 48h).
3. **Visit grouping fields (`table_session_id` + 60-minute rule)** — prevent multiple orders in one sitting from inflating visit counts.
4. **Menu item `available_from` & availability toggle timestamps** — prevent new or out-of-stock items from being falsely flagged as unpopular.
5. **Cancellation / rejection reason taxonomy** — standardized enum (`customer_cancelled`, `staff_rejected`, `out_of_stock`, `unpaid_timeout`, `delivery_unavailable`, `cafe_device_no_ack`, `other`).
6. **Promised ready timestamp (`promised_ready_at`) vs actual `ready_at`** — measures prep-time overruns objectively.
7. **<15-second Feedback entity** — optional link to `order_id`, rating, positive/negative quick-tag chips, optional 1-line suggestion (PII-scrubbed), `is_verified_order` flag.
8. **Granular Consent Log entity** — unbundled purposes (`transactional_whatsapp`, `marketing_opt_in`, `feedback_contact_opt_in`, `live_location_session`), notice version, timestamps, source, withdrawal timestamp.
9. **Owner action feedback** — `useful` / `dismissed` / `done` status on recommended action cards.
10. **Customer data erasure / anonymization workflow** — removes personal identifiers while keeping GST invoice totals and aggregate analytics intact.

---

## 8. Scope Split *(Proposal — Nothing Is Dropped)*

| Area | **First Cafe Trial — Stage 1 (Proposal)** | **Later — Stages 2–4 (Proposal)** |
|---|---|---|
| **Auth & Cafe** | **Built:** Multi-cafe isolated auth & sessions, `OWNER`/`MANAGER`/`BARISTA_STAFF`, cafe profile, hours, pay-at-pickup toggle, tables w/ areas & QR generation, physical/virtual device separation. **Planned Phase (d):** Separate additive **`Cashier`** and **`Kitchen`** logins (keeping existing roles working), **staff attendance, shifts & salary**. | Multi-outlet Head Office dashboard, Central Kitchen, Task/SOP checklists (Stepwise parity), statutory PF/ESIC/PT payroll filings. |
| **Menu** | **Built:** Categories, products, variants, add-ons, prices, **menu/price versioning**, availability toggles & timestamps, prep times, short codes & favourites. | Channel/area-specific dynamic pricing, aggregator menu push (Stage 4). |
| **Ordering & Pre-Arrival** | **Built:** Takeaway, Table QR (`TABLE_QR`), staff dine-in (`DINE_IN`), Pre-arrival (5-min window, optional foreground live location, `"I've arrived"` button), Direct delivery (mandatory staff acceptance), mock WhatsApp OTP verification, 60s cafe device ACK, idempotency, offline pause. **Planned Phase (c):** Real WhatsApp BSP + **`"Hi"` menu link** bot. **Planned (D-12):** **Waiter phone ordering** straight to kitchen. | Self-service kiosk, Table reservation manager, custom-domain restaurant website & widgets, Swiggy/Zomato/ONDC/fleet integrations (Stage 4 — partner-approval gated). |
| **Kitchen & POS** | **Built:** Kitchen queue screen (`New order`, `Needs approval`, `Not yet`, `Preparing`, one-tap `Ready`, auto-heartbeat `Online`/`Offline`), POS billing, browser thermal print (58mm/80mm) w/ incremental KOT & duplicate reprint, pre-bill item void/reduce, move bill, basic GST/tax calculation *(unconfirmed pending CA)*, receipt QR token. **Planned Phase (c):** Offline counter billing + PIN unlock + idempotent sync & mismatch flags (M8), swappable ESC/POS printing adapters & hardware cert (M9). | Advanced multi-station KDS (aggregated prep lists, kitchen out-of-stock toggle), Token display TV with voice alerts, Wireless waiter calling buttons. |
| **Payments, Expenses & Vendors** | **Built:** Cash + cafe UPI QR (manual staff verification) + manual **`CARD`** payment (`"Card payment approved"` checkbox, no card details stored), split payments, separate payment statuses, settle/waive unpaid no-shows, refund records, day-end closing split by **Cash / UPI / Card** & mismatch review. **Planned Phase (b):** **Expenses with categories** and **vendor bills (paid & pending amounts)**. | Integrated payment gateways/EDC machines, UPI Soundbox, automated order reconciliation, GSTR-1/2/3B exports, e-invoice/e-way bills, Tally/accounting sync. |
| **Customers, Stock & CRM** | **Built:** Customer profiles, consent log, optional counter phone. **Planned (M10):** <15-sec feedback capture, manual WhatsApp offer list (consented only), DPDP erasure sweep. **Planned Phase (d):** **Live stock with low-stock warnings**. | Multi-stage recipes & food-cost variance, POs/vendor marketplace comparison, CRM segmentation tags, loyalty & virtual wallet (RBI PPI check), automated WhatsApp/SMS campaigns (Meta/DLT gated). |
| **Dashboard, Reports & Insights** | **Built Phase (a) (`M7.8`):** **Owner dashboard** (today's sales, bills, average bill, payment split, hourly sales, top items; expenses/profit marked `"Not added yet"`) and **Monthly report** (daily sales, best sellers, payment & order-type splits; month selector). **Planned Phase (b):** Expenses & profit populated once `M7.9` ships. **Planned (M10):** Core unidentified order share & `Regular / New / Returning` segments. | Full UX-researcher **Customer Insights infographic dashboard**, basket combinations, retention cohorts, AI theme grouping & evidence-backed action cards (zero PII to LLMs). |
| **Test UI (D-07)** | Plain test screens built **immediately after** ordering, pre-arrival, and kitchen backend work. | Full responsive Next.js frontend, branding, artwork, animations, polish. |

### 8.1 Exact Definition of "Sales" *(Dashboard, Monthly Report & Day-End — Matches to the Paise)*

To keep the Owner Dashboard, Monthly Report, and Day-End Closing 100% consistent, all three use **integer paise** and the **cafe's configured `timezone` and `business_date`**:

| Item | How It Counts |
|---|---|
| **Included in `Sales`** | Every order that is **fully `PAID`, `REFUNDED`, OR `COMPLETED`** and **NOT** `CANCELLED`, `REJECTED`, or `EXPIRED`, counted **once** on its cafe `business_date` (using the shared `countableSalesOrderWhere` + `aggregateCountableSalesOrders` function in [sales.ts](../src/modules/billing/sales.ts) across Day-End, Dashboard, and Monthly Report). Table-session orders are grouped by `(business_date, table_session_id)`. Tax (GST) is included in `Sales` and also shown separately as `taxPaise`. |
| **Pay-then-Ready vs Ready-then-pay** | Orders paid in full before the kitchen marks them `READY` are counted in `Sales` immediately while staying in the kitchen queue (and remaining visible as `READY` until staff complete them). Ready-then-pay orders transition to `COMPLETED` + `PAID` and are counted **once**. |
| **Discounts** | **Deducted from `Sales`** (sales are **net of discounts** — both order-level and table-session discounts, with `FLAT_PAISE` clamped to the countable subtotal). `discountPaise` is also shown separately. |
| **Cancelled / Rejected / Expired orders** | **Excluded** from `Sales` (`0` contribution, even if money was previously collected — refund is handled via `REFUND_PENDING` / `REFUNDED`). Counted separately as `cancelledOrderCount`. |
| **Open / unpaid / partially paid orders** | Orders that are neither fully `PAID` nor `COMPLETED` (including `UNPAID`, `PARTIALLY_PAID`, `PENDING_VERIFICATION`, `FAILED`) are **excluded** from `Sales` until fully paid or completed. *(Paid money received on a partial payment still appears in Day-End/Payment Split cash/UPI/card drawer totals.)* |
| **Refunds** | Non-void **refunded** orders (`paymentStatus === 'REFUNDED'`) **still count in `Sales`** whether or not `orderStatus === 'COMPLETED'`. Refunds are shown separately in `refundsPaise` and **subtracted per payment method** (`cash = cashPaid - cashRefunded`, `upi = upiPaid - upiRefunded`, `card = cardPaid - cardRefunded`) to match Day-End verbatim. |
| **Closed Day-End records** | Already-closed `day_end_closings` rows are **never rewritten** when orders change later. |
| **Waived amounts** | **NOT subtracted from `Sales`** and **not** counted in Cash/UPI/Card collected totals. Shown separately as `waivedPaise`. |
| **Bills & Average bill** | `billCount` = standalone completed orders + distinct `table_session_id`s with at least one completed order. `averageBillPaise` = `Sales / billCount` rounded half-up in integer paise (`0` if `billCount === 0`). |
| **Hourly / Channel / Item breakdowns** | Table-session net totals and discounts are allocated proportionally using largest-remainder integer paise so `sum(hourlySales) === today.salesPaise`, `sum(dailySales) === month.salesPaise`, and `sum(byOrderType) === month.salesPaise` down to the exact paise. Cancelled/removed item quantities (`activeQuantity = 0`) are excluded from top items & best sellers. |
| **Expenses & Profit** | **Built Phase (b) (`M7.9`).** Expenses = `ACTIVE` standalone expenses (`expense_date`) + `ACTIVE` vendor bills **once** (`bill_date`); vendor bill payments **never** double-count. Cash drawn from the counter drawer reduces Day-End `expectedCashPaise`. When no expenses exist, API returns `amountPaise: null` with label **`"Not added yet"`**. Once expenses exist, **`Estimated profit = Sales − Tax − Refunds − Waived − Expenses`**, where **`Refunds` and `Waived` subtract ONLY amounts belonging to orders or table bills counted in sales** (refunds/waivers on cancelled or uncounted orders do NOT reduce profit; Day-End and Payment Split remain unchanged and still show all refunds/waivers). **Later-date refunds:** A refund issued on Day 2 for a countable sale from Day 1 stays dated on Day 2 (`refundedAt` in the cafe's timezone) — Day 1's closed Day-End and sale remain untouched, while Day 2's Day-End, Payment Split, and Estimated profit subtract the refund because the money actually left on Day 2. *(Across month boundaries, the refund reduces the month in which it was issued.)* |

---

## 9. Conflicts & Tensions Identified with `docs/HANDOFF.md`

| # | Conflict / Tension | Details | Resolution / Status |
|---|---|---|---|
| C-01 | **Frontend timing (`§7.4` vs `§15.7`)** | §7 places functional frontend after all backend modules & testing; §15.7 approves plain test screens right after ordering, pre-arrival, and kitchen backend work. | **Resolved:** §15.7 takes precedence. |
| C-02 | **Full parity vs lean startup (`§9/§13.5` vs `§15.2`)** | §9/§13.5 warn against overengineering; §15.2 sets full Petpooja parity as the goal. | **Resolved via staging:** Stage 1 stays lean for the first cafe trial; full parity is retained across Stages 2–4. |
| C-03 | **Pay-at-pickup OFF + manual UPI (`§6` vs `§15.4`)** | No auto payment confirmation exists yet, so pay-at-pickup OFF requires manual UPI verification per online order. | **Accepted default (OQ-01, configurable):** Hold in `PENDING_ACCEPTANCE` / `PENDING_VERIFICATION` until staff verify. |
| C-04 | **Counter phone optional vs WhatsApp verification (`§15.3` vs `CUSTOMER_INSIGHTS.md`)** | §15.3 says customers verify through WhatsApp when ordering, while counter billing keeps phone optional. | **Accepted default (OQ-02, configurable):** §15.3 applies to **self-service ordering only**; counter walk-ins stay optional 1-tap phone. |
| C-05 | **Delivery + unpaid-order block (`§6` vs `§15.1`)** | Clarifies whether direct delivery counts as an advance order blocked by BR-06. | **Accepted default (OQ-03, configurable):** Yes, BR-06 applies to direct delivery (blocking states defined in Section 5.3). |
| C-06 | **Offline billing stack (`§8` vs `§15.6`)** | §8 does not specify browser local storage or thermal KOT printing bridge architecture for offline devices. | **Addressed in [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md) §8** (device/printer model check still needed). |
| C-07 | **Manual WhatsApp offers (`§6` vs `§15.3`)** | Verification requires transactional WhatsApp Business API/BSP (Stage 1); promotional offers remain manual (BR-13) until Stage 2. | **Distinguished cleanly.** |
| C-08 | **Card payment timing (`OQ-12` vs `2026-12-31`)** | Previous docs deferred card payments to Stage 2 alongside gateways/EDC. | **Updated (D-12):** Manual **`CARD`** recording + Cash/UPI/Card day-end split move to **Phase (a)**; automatic EDC/gateway integration stays in Stage 2. |
| C-09 | **3 staff roles vs 4 separate logins (`§3` vs `2026-12-31`)** | Codebase has `OWNER`, `MANAGER`, and `BARISTA_STAFF`. Founder requires separate logins for `Owner`, `Manager`, `Cashier`, and `Kitchen`. | **Resolved additively (Phase (d)):** Add `CASHIER` and `KITCHEN` roles while keeping `OWNER`, `MANAGER`, and `BARISTA_STAFF` working. |
| C-10 | **Dashboard, expenses, vendors, stock & staff placement** | Previously grouped under Stages 2–3 in `FEATURE_PARITY.md`. | **Updated (D-13):** Pulled into Phases **(a)**, **(b)**, and **(d)** without removing or downgrading any other Stage 2–4 item. |
| C-11 | **WhatsApp `"Hi"` menu link bot** | Existing docs covered OTP verification & manual offers but did not list `"Hi"` → menu link explicitly. | **Added to Phase (c)** alongside real WhatsApp BSP onboarding (requires Meta approval). |
| C-12 | **Waiter phone ordering** | Previously Stage 2 Captain app only. | **Kept in full plan (D-12)** and documented in §4.6 (not yet built). |
| C-13 | **`DINE_IN` vs `TABLE_QR` channel** | Codebase added `DINE_IN` (`0008_add_dine_in_channel`) for staff table orders; older PRD text referenced `TABLE_QR` generally. | **Updated (D-14):** `DINE_IN` = staff table orders; `TABLE_QR` = customer QR orders. |

---

## 10. Accepted Defaults & Open Questions *(Configurable)*

`OQ-01` through `OQ-05` and `OQ-07` through `OQ-12` are **accepted as configurable defaults** for planning and implementation. **`OQ-06` (GST) remains UNCONFIRMED** until verified by an accountant.

| ID | Topic | Status | Default *(Configurable per cafe)* |
|---|---|---|---|
| **OQ-01** | Pay-at-pickup OFF proof of payment | Accepted (configurable) | Order enters `PENDING_ACCEPTANCE` with `PENDING_VERIFICATION`; customer pays cafe UPI QR (+ optional UTR/last 4 digits); staff verify manually before `NOT_YET`/`PREPARING`. |
| **OQ-02** | WhatsApp verification scope & fallback | Accepted (configurable) | Applies to **self-service ordering only** (counter walk-ins stay optional phone). Fallback: order at counter if WhatsApp/BSP delivery fails. |
| **OQ-03** | Direct delivery rules & SLA | Accepted (configurable) | BR-06 applies to delivery. Acceptance SLA warning at **5 min**; auto-expire after **10 min** untouched. Fulfillment uses cafe's own staff/rider in Stage 1. |
| **OQ-04** | Offline detection & price mismatch sync | Accepted (configurable) | Heartbeat timeout **60s** (or manual toggle) pauses online ordering. Mismatched offline bills are **saved** and flagged for Manager/Owner acknowledgement before day-end close. |
| **OQ-05** | Suspicious table order & no-show window | Accepted (configurable) | Suspicious: `>= 3` simultaneous unpaid orders within 15 min, or value > **₹2,000**. Pre-arrival no-show grace window: **30 min** past arrival window end before Manager/Owner can cancel (`unpaid_timeout`). |
| **OQ-06** | **GST configuration & invoice format (per cafe)** | **UNCONFIRMED — needs CA/accountant** | Per-cafe tax setting supporting **tax-inclusive** or **tax-exclusive** menu prices and configurable GST rates/number format. Placeholder default: 5% GST (2.5% CGST + 2.5% SGST). **Must be confirmed by each cafe's accountant before live billing.** |
| **OQ-07** | **"Regular"** customer threshold | Accepted (configurable) | `>= 4` completed visits in trailing **30 days** (per-cafe setting). |
| **OQ-08** | Unverified counter phones in segments | Accepted (configurable) | Store as `unverified_counter`; show confidence note & warn Manager if 1 phone appears on `> 5` unrelated bills/day. |
| **OQ-09** | Receipt QR attribution/feedback window | Accepted (configurable) | Valid for **48 hours** after bill completion. |
| **OQ-10** | DPDP erasure SLA & verification | Accepted (configurable) | Verify via WhatsApp from registered number; anonymize PII within **15 days** (under statutory 90-day ceiling). Legal check pending before launch. |
| **OQ-11** | Pre-arrival auto-prep lead time | Accepted (configurable) | Auto-promote `NOT_YET` → `PREPARING` at `arrival_window_start - item_max_prep_time - 2 min` buffer (or immediately on `"I've arrived"`). |
| **OQ-12** | Offline & manual payment modes | Updated (2026-12-31, configurable) | Online/counter supports Cash and cafe UPI today (`PENDING_VERIFICATION` or locally verified); **manual `CARD` recording planned in Phase (a)**. Automatic card/gateway/EDC integration stays Stage 2. Offline billing remains Cash & cafe UPI initially unless manual offline card recording is added during M8. |
