# .ZIP — Product Requirements Document (PRD)

> **Status:** Planning baseline (documentation only; nothing implemented).
> **Source of truth:** [HANDOFF.md](HANDOFF.md) — especially §6 (business rules) and §15 (founder-approved decisions dated 2026-12-25). Where §15 differs from earlier sections of `HANDOFF.md`, **§15 applies**.
> **Companion docs:** [FEATURE_PARITY.md](FEATURE_PARITY.md) · [CUSTOMER_INSIGHTS.md](CUSTOMER_INSIGHTS.md)

---

## 1. Product Summary & Guiding Constraints

- **Product:** `.ZIP` — cafe management, ordering, and customer intelligence platform for independent cafes in India (initial market: Bhopal; first demo cafe: **One Bite**).
- **Team & audience:** Two-person startup serving busy, non-technical cafe owners, baristas working fast during rush hour, and walk-in/regular customers.
- **No customer app download:** Customers interact exclusively through mobile web, table QR codes, and WhatsApp.
- **Multi-cafe from day one:** Every business record belongs to a cafe (`cafe_id`). Users access only authorized cafes. Never hardcode One Bite as a single-cafe system.
- **Core rule:** Backend and functional reliability first. Plain test screens are built right after ordering, pre-arrival, and kitchen backend work (D-07). Visual polish and branding come last.

---

## 2. Founder-Approved Decisions (`HANDOFF.md` §15)

| ID | Decision (2026-12-25) |
|---|---|
| **D-01** | Delivery orders are in scope and require staff acceptance. |
| **D-02** | Full feature parity with Petpooja, plus pre-arrival ordering and customer intelligence. Build is staged; nothing is dropped. |
| **D-03** | Customers browse without login and verify through WhatsApp when ordering. |
| **D-04** | Pay at pickup is a per-cafe setting. Existing acceptance and unpaid-order rules apply. |
| **D-05** | Arrival is a 5-minute window. Live location is optional and only while the page is open. Include an **"I've arrived"** button. No reliance on background GPS. |
| **D-06** | Counter billing and kitchen ticket printing work offline on the billing device and sync without duplicates. Offline bills use the last synced menu and price version; the server checks on sync and flags mismatches. Online ordering pauses while the cafe is offline. |
| **D-07** | Plain test screens are built after ordering, pre-arrival, and kitchen backend work. |

---

## 3. User Roles & Permissions

All staff roles (`Barista/Staff`, `Manager`, `Owner`) are **scoped to specific authorized cafe(s)** (`cafe_id`). A user assigned to Cafe A can never read or modify Cafe B's data.

| Role | Can Do | Cannot Do |
|---|---|---|
| **Customer** *(no login to browse; WhatsApp-verified when placing self-service orders)* | Browse cafe menu & availability without login; customise items; place takeaway, table QR, pre-arrival, and direct delivery orders (after WhatsApp verification); choose a 5-minute arrival window; optionally share foreground live location while page is open; tap **"I've arrived"**; view **only their own** orders and status; cancel **only before preparation begins**; submit <15-second feedback; manage marketing consent & request data deletion. | See other customers' orders, phone numbers, or data; submit trusted prices/totals; accept/reject orders; mark payments paid; change order kitchen statuses; view cafe reports or staff screens; bypass unpaid-order block. |
| **Barista / Staff** *(tablet or browser; scoped to assigned cafe)* | View incoming orders & kitchen queue (`Not yet`, `Queued`, `Preparing`, one-tap `Ready`); mark `Completed` / handed over; accept or reject pending orders (suspicious table QR, first-time customer, delivery) — *within manager-granted rights*; punch counter walk-in orders (including offline + KOT print); verify manual UPI payments and record Cash/UPI paid; capture optional customer phone on counter bill; flag/resolve basic stock-outs (if granted). | Access other cafes; change cafe settings, operating hours, tax/GST setup, or pay-at-pickup toggle; edit staff roles or view sensitive financial/P&L reports; export customer phone lists or send marketing offers; delete settled bills/audit logs without manager/owner override; edit menu base prices. |
| **Manager** *(scoped to assigned cafe/branch)* | Everything Barista/Staff can do, **plus:** manage day-to-day cafe menu & availability, tables/QR codes, discounts (within configured limits), inventory updates, review offline price-mismatch flags, handle order cancellations/refund records, view authorized customer phone numbers (for operational follow-up) and cafe operational/sales/customer reports, manage non-owner staff schedules/basic rights (if granted by Owner). | Change ownership, delete the cafe, access billing/subscription plans, view or edit another cafe unless explicitly assigned, override Owner-only permissions, send unconsented marketing messages, alter audit logs. |
| **Owner** *(scoped to own cafe(s))* | Full control over their authorized cafe(s): cafe profile, operating hours, pay-at-pickup toggle, GST/tax settings, staff accounts & role permissions, menu & pricing versions, tables, inventory, discounts, refunds, offline sync mismatch resolution, payment reconciliation, customer records & authorized phone access, manual WhatsApp offers (to consented customers only), all sales reports, customer intelligence dashboard & evidence-backed action recommendations. | Access any cafe they do not own; alter immutable audit logs; view customer PII for unconsented purposes; bypass server-side price/validation rules. |

---

## 4. Core Order Workflows

Every self-service order flow (Takeaway, Table QR, Pre-Arrival, Delivery) validates **server-side pricing** (BR-09), checks **idempotency key** against bad Wi-Fi retries (BR-08), checks **cafe online status** (BR-19 — pauses online ordering while cafe is offline), and checks **WhatsApp verification** (BR-15) plus **unsettled unpaid-order block** for advance orders (BR-06).

### 4.1 Takeaway Order (Mobile Web)
1. **Browse (no login):** Customer opens cafe mobile web menu, selects items, variants, and add-ons.
2. **Pause check:** If the cafe is marked offline (D-06), checkout is blocked with a clear *"Cafe is temporarily offline for online orders"* message.
3. **Verify & consent:** Customer verifies phone via WhatsApp (D-03). Separate unchecked opt-in shown for marketing offers (never bundled).
4. **Place order:** Server checks idempotency key, calculates authoritative prices/taxes, checks unsettled unpaid orders (BR-06), and creates order.
   - If **first-time customer** (BR-05) → `Pending Acceptance`.
   - Else if cafe **pay-at-pickup = ON** (D-04) → `Queued` (with payment = `Unpaid`).
   - Else (**pay-at-pickup = OFF**) → `Pending Acceptance` / awaiting manual UPI verification (`Pending Verification`) before preparation begins.
5. **Payment:** Customer pays via cafe's UPI QR (or cash at counter if pay-at-pickup ON). Staff verify UPI and mark payment `Paid` (BR-02, BR-03).
6. **Kitchen & pickup:** Kitchen views order (`Queued` → `Preparing` → one-tap `Ready`). Customer tracks status on web/WhatsApp and picks up → `Completed`.
7. **Cancellation & failures:**
   - Customer may cancel **only before preparation begins** (`Pending Acceptance`, `Not yet`, `Queued`) → `Cancelled`.
   - Once `Preparing` starts, customer self-cancellation is blocked; only Manager/Owner may cancel/refund with reason.
   - Duplicate Wi-Fi retry returns the existing order (no duplicate created).
   - If WhatsApp verification fails/unavailable → order cannot be submitted online (see Open Question OQ-02).
   - If item becomes out of stock after placing → staff reject/cancel with reason `out_of_stock` and record refund if already paid.

### 4.2 Table QR Order (Dine-In)
1. **Scan & browse (no login):** Customer scans table-specific QR code, opening the menu tagged with `table_id` (and active `table_session_id`).
2. **Verify & place:** Customer customises items, verifies via WhatsApp (D-03). Server validates prices, idempotency key, and cafe online status.
3. **Acceptance check:**
   - If **suspicious** (BR-04 — e.g., unusual volume/repeat unverified pattern) OR **first-time customer** (BR-05) → holds in `Pending Acceptance` (never silently auto-blocked).
   - Otherwise → routes to `Queued`.
4. **Kitchen & serving:** Kitchen prepares (`Queued` → `Preparing` → one-tap `Ready`). Staff serve at table → `Completed`.
5. **Payment:** Paid via cafe's UPI QR or cash (table order can be settled at table/counter per cafe habit). Staff verify UPI and mark `Paid`.
6. **Cancellation & failures:**
   - Customer can cancel **only before `Preparing` begins**.
   - Multiple orders from the same customer within 60 minutes (or same `table_session_id`) group as **1 visit**.
   - Suspicious order rejected by staff → `Rejected` with reason logged; no payment collected (or refund recorded if pre-paid).

### 4.3 Pre-Arrival Order (Main Differentiator)
1. **Browse & select arrival window:** Returning/new customer opens mobile web (no login), builds order (often repeating usual items), and selects a **5-minute arrival window** (e.g., `10:15–10:20`). Generally for walking customers within ~10 minutes.
2. **Optional live location (D-05):** Customer may opt in to share **foreground live location while the page stays open** (browser prompt; discarded after completion; never relies on background GPS).
3. **Verify & unpaid check:** Customer verifies via WhatsApp (D-03). Server checks unsettled unpaid orders (BR-06) — blocked until settled if any exist.
4. **Order placement & payment rule:**
   - If **first-time customer** (BR-05) → `Pending Acceptance`.
   - If **pay-at-pickup = OFF** → requires manual UPI payment verification (`Pending Verification`) before starting prep.
   - If **pay-at-pickup = ON** → accepted into **`Not yet`** with payment `Unpaid`.
5. **Kitchen scheduling:** Order lands in kitchen queue under **`Not yet`**, scheduled around the 5-minute arrival window (or adjusted if customer's foreground location indicates closer/further walking arrival).
   - Customer also has an **"I've arrived"** button (D-05) at any time — tapping it immediately highlights the order as *Arrived* / promotes to `Queued` if still in `Not yet`.
6. **Preparation & pickup:** Kitchen taps through `Not yet` → `Queued` → `Preparing` → **one-tap `Ready`** so the drink is fresh on arrival. Customer collects, pays if `Unpaid`, staff verify UPI/cash → `Paid`, order → `Completed`.
7. **Cancellation & failures:**
   - Customer can cancel **only before `Preparing` begins**.
   - Customer closes page / denies live location → flow works identically using the 5-minute window and **"I've arrived"** button.
   - Customer never arrives (no-show): stays `Ready` until staff mark `No-Show / Cancelled` after cafe grace window; if `Unpaid`, customer remains blocked from new advance orders until settled (BR-06; see OQ-05).

### 4.4 Direct Delivery Order (D-01)
1. **Browse & enter delivery details:** Customer browses without login, selects items, enters delivery address & landmark (no third-party aggregator needed in Stage 1).
2. **Pause & verification check:** Blocked if cafe is offline (D-06). Customer verifies phone via WhatsApp (D-03). Server validates prices, taxes, and any delivery fee, plus idempotency key and unpaid-order check (BR-06).
3. **Mandatory staff acceptance (D-01 / BR-05):** **Every** delivery order enters **`Pending Acceptance`** — never goes straight to the kitchen.
4. **Staff review:** Staff check delivery feasibility/distance, item availability, and payment status (if prepaid UPI, verify manually -> `Paid` or hold in `Pending Verification`), then either **Accept** (`Queued` / `Not yet`) or **Reject** (`Rejected` with reason).
5. **Kitchen & fulfillment:** Kitchen prepares (`Queued` → `Preparing` → one-tap `Ready`). Staff hand off for delivery (`Out for Delivery` optional sub-step or handed off) → `Completed` upon delivery confirmation.
6. **Cancellation & failures:**
   - Customer can cancel **only before `Preparing` begins**.
   - Staff reject (out of delivery zone, no rider, out of stock, unverified payment) → `Rejected` with reason logged and refund recorded if pre-paid.
   - *Note:* Third-party fleet/aggregator integrations (Swiggy/Zomato/ONDC/Shadowfax) are Stage 4, blocked pending partner approvals.

### 4.5 Counter / Walk-In Order (POS — Online & Offline)
1. **Online counter order:**
   - Barista selects items on POS (optional non-blocking `+91` phone field for WhatsApp bill / reorder; skipped in 1 tap so queues never slow down).
   - Server calculates authoritative price/tax (or device uses latest synced version while offline).
   - Customer pays Cash or cafe UPI QR. Staff verify UPI / take cash and mark `Paid`.
   - Kitchen ticket prints (KOT) and order appears in kitchen queue (`Queued` → `Preparing` → one-tap `Ready` → `Completed`).
   - Printed receipt includes a small **Receipt QR token** for optional retroactive linking & <15-second feedback.
2. **Offline counter order & KOT printing (D-06):**
   - When internet drops, the billing device switches to **offline mode**: online customer ordering pauses automatically (once server detects cafe offline).
   - Barista continues taking counter orders and printing **KOT tickets locally** using the **last synced menu and price version** (`menu_version_id`). Each offline bill gets a client-generated **idempotency key**.
   - Offline phone capture (if entered) is saved locally; no WhatsApp messages fire until back online.
3. **Reconnect & idempotent sync (D-06):**
   - Device replays queued offline bills to the server.
   - Server deduplicates via idempotency key (zero duplicate orders/bills).
   - Server validates each bill's `menu_version_id` and item prices against the current/expected server version. Any discrepancy is accepted for audit continuity (never silently drops real cash collected!) and **flagged as a price/menu mismatch** for Manager/Owner review.
   - Once synced and healthy, cafe returns online and online ordering resumes.
4. **Cancellation & failures:**
   - Unprepared order can be cancelled by staff/manager with reason; settled/printed bills require Manager/Owner authorization + audit log + refund record.
   - Thermal printer failure: order still saves in POS/kitchen queue screen with retry-print button.

---

## 5. Order Statuses & Payment Statuses *(Kept Strictly Separate)*

**Never combine order progress and payment state into one status field.** An order can be `Completed` while `Unpaid` (e.g., no-show / pay-later dispute) or `Cancelled` while `Paid` (needing a `Refund Pending` / `Refunded` record).

### 5.1 Order Statuses & Allowed Transitions

| Order Status | Meaning |
|---|---|
| `PENDING_ACCEPTANCE` | Waiting for staff acceptance (suspicious table QR, first-time customer, all delivery orders, or manual payment review before prep). |
| `NOT_YET` | Accepted scheduled order (primarily pre-arrival) waiting for its prep trigger time / "I've arrived". |
| `QUEUED` | Accepted and ready for kitchen to start making now. |
| `PREPARING` | Barista/kitchen has started preparing. Customer can no longer self-cancel. |
| `READY` | One-tap `Ready` pressed by kitchen; waiting for pickup, serving, or dispatch. |
| `OUT_FOR_DELIVERY` | *(Delivery only, optional)* Handed to rider/staff for delivery. |
| `COMPLETED` | Handed to customer / served / delivered. Terminal for fulfillment. |
| `CANCELLED` | Cancelled before completion (by customer pre-prep or by staff/manager). Terminal. |
| `REJECTED` | Declined by staff while in `PENDING_ACCEPTANCE`. Terminal. |

| From | To | Who Can Trigger | Guard / Condition |
|---|---|---|---|
| *(new)* | `PENDING_ACCEPTANCE` | System (on submit) | First-time customer, suspicious table QR, all delivery orders, or pay-at-pickup OFF awaiting manual UPI verification. |
| *(new)* | `NOT_YET` | System (on submit) | Returning pre-arrival order allowed straight to schedule (pay-at-pickup ON or paid). |
| *(new)* | `QUEUED` | System / Barista / Staff | Immediate counter/QR/takeaway order meeting acceptance & payment rules. |
| `PENDING_ACCEPTANCE` | `NOT_YET` | Barista / Staff / Manager / Owner | Accepted pre-arrival order whose prep time is not yet due. |
| `PENDING_ACCEPTANCE` | `QUEUED` | Barista / Staff / Manager / Owner | Accepted immediate order (or delivery accepted for prep). |
| `PENDING_ACCEPTANCE` | `REJECTED` | Barista / Staff / Manager / Owner | Mandatory rejection reason (out of stock, zone, suspicious, unpaid timeout). |
| `PENDING_ACCEPTANCE` | `CANCELLED` | Customer *(own order)* / Manager / Owner | Before prep begins. |
| `NOT_YET` | `QUEUED` | System (timer) / Customer (`"I've arrived"`) / Staff | Scheduled prep window reached, or customer tapped `"I've arrived"`, or manual start. |
| `NOT_YET` | `CANCELLED` | Customer *(own order)* / Manager / Owner | Before prep begins. |
| `QUEUED` | `PREPARING` | Barista / Staff / Manager / Owner | Kitchen starts making item(s). |
| `QUEUED` | `CANCELLED` | Customer *(own order)* / Manager / Owner | Before prep begins (BR-07). |
| `PREPARING` | `READY` | Barista / Staff / Manager / Owner | Primary kitchen action: **one-tap `Ready`**. |
| `PREPARING` | `CANCELLED` | Manager / Owner **only** | Exception only (e.g., spill/stock-out); mandatory reason + audit log. |
| `READY` | `OUT_FOR_DELIVERY` | Barista / Staff / Manager / Owner | Delivery orders only. |
| `READY` | `COMPLETED` | Barista / Staff / Manager / Owner | Picked up / served at table. |
| `READY` | `CANCELLED` | Manager / Owner **only** | No-show / spoilage exception; mandatory reason + audit log. |
| `OUT_FOR_DELIVERY` | `COMPLETED` | Barista / Staff / Manager / Owner | Confirmed delivered. |
| `OUT_FOR_DELIVERY` | `CANCELLED` | Manager / Owner **only** | Failed delivery; mandatory reason + audit log. |

### 5.2 Payment Statuses & Allowed Transitions

**Payment methods (Stage 1):** `CASH`, `UPI` *(cafe's own QR; manual staff verification — automatic gateway confirmation is NOT implemented in Stage 1)*.

| Payment Status | Meaning |
|---|---|
| `UNPAID` | No payment received or submitted yet (e.g., pay-at-pickup order, counter bill before payment, unsettled no-show). |
| `PENDING_VERIFICATION` | Customer indicates they paid via cafe UPI QR (or shared reference/UTR); waiting for staff to verify in bank/UPI app/soundbox. |
| `PAID` | Verified by staff (cash collected or UPI receipt confirmed). |
| `FAILED` | Staff could not verify payment / customer payment failed or bounced. |
| `REFUND_PENDING` | Paid order was cancelled/rejected; manual refund owed to customer. |
| `REFUNDED` | Refund issued (cash/UPI) and recorded by Manager/Owner with reference & reason. |

| From | To | Who Can Trigger | Guard / Condition |
|---|---|---|---|
| *(new)* | `UNPAID` | System | Order created without verified payment. |
| `UNPAID` | `PENDING_VERIFICATION` | Customer *(own order)* / Staff | Customer claims UPI transfer completed. |
| `UNPAID` | `PAID` | Barista / Staff / Manager / Owner | Cash received or UPI verified directly at counter (BR-02). |
| `PENDING_VERIFICATION` | `PAID` | Barista / Staff / Manager / Owner | Staff confirms payment received in cafe UPI/bank app. |
| `PENDING_VERIFICATION` | `FAILED` | Barista / Staff / Manager / Owner | Transfer not received; note/reason logged. |
| `FAILED` | `PENDING_VERIFICATION` / `PAID` | Customer / Staff | Customer retries payment and staff verifies. |
| `PAID` | `REFUND_PENDING` | System (on cancel/reject) / Manager / Owner | Automatically flagged when a `PAID` order becomes `CANCELLED` or `REJECTED`. |
| `REFUND_PENDING` | `REFUNDED` | Manager / Owner **only** | Refund completed manually; amount, mode, reason & timestamp logged in audit trail. |

---

## 6. Business & Operational Rules (`BR-01` – `BR-20`)

### From `docs/HANDOFF.md` §6 (Original Rules)
| ID | Rule | Source |
|---|---|---|
| **BR-01** | Customers pay using the cafe's own UPI QR or cash. | `HANDOFF.md` §6 |
| **BR-02** | Staff verify UPI payments and mark orders paid. | `HANDOFF.md` §6 |
| **BR-03** | Automatic payment confirmation is not currently implemented. | `HANDOFF.md` §6 |
| **BR-04** | Suspicious table orders wait for staff acceptance rather than being automatically blocked. | `HANDOFF.md` §6 |
| **BR-05** | First-time customer orders and all delivery orders require staff acceptance. | `HANDOFF.md` §6, §15.1 |
| **BR-06** | Customers with unsettled unpaid orders cannot place new advance orders until settlement. | `HANDOFF.md` §6 |
| **BR-07** | Customers can cancel only before preparation begins. | `HANDOFF.md` §6 |
| **BR-08** | Duplicate requests caused by bad Wi-Fi (or offline replays) must not create duplicate orders. | `HANDOFF.md` §6, §15.6 |
| **BR-09** | Prices must always be calculated and validated on the server (never trust client-submitted prices). | `HANDOFF.md` §6 |
| **BR-10** | Customers can see only their own orders. | `HANDOFF.md` §6 |
| **BR-11** | Customer phone numbers are accessible only to authorised staff. | `HANDOFF.md` §6 |
| **BR-12** | Customer-entered text must be escaped before display (XSS protection). | `HANDOFF.md` §6 |
| **BR-13** | Offers are initially sent manually by the owner through WhatsApp, only to customers who have consented. | `HANDOFF.md` §6 |

### From `docs/HANDOFF.md` §15 (Founder-Approved Decisions) & Insights Alignment
| ID | Rule | Source |
|---|---|---|
| **BR-14** | Direct delivery orders are in scope and always require staff acceptance before preparation. | `HANDOFF.md` §15.1 |
| **BR-15** | Customers browse without login and verify through WhatsApp when placing self-service orders. | `HANDOFF.md` §15.3 |
| **BR-16** | Pay at pickup is a per-cafe setting; BR-04, BR-05, and BR-06 still apply regardless of setting. | `HANDOFF.md` §15.4 |
| **BR-17** | Pre-arrival uses a 5-minute arrival window, optional foreground live location only while the page is open, and an **"I've arrived"** button. Never depend on background GPS. | `HANDOFF.md` §15.5 |
| **BR-18** | Counter billing and KOT printing work offline on the billing device using the last synced menu/price version, then sync idempotently. Server checks menu/price versions on sync and flags mismatches. | `HANDOFF.md` §15.6 |
| **BR-19** | Online customer ordering pauses automatically while the cafe is offline. | `HANDOFF.md` §15.6 |
| **BR-20** | Customer segments are mutually exclusive per cafe, evaluated in exact order: **New** (first-ever visit in period AND only 1 visit so far) → **Regular** (`>= 4` visits in last 30 days, configurable per cafe) → **Returning** (everyone else). Orders by the same customer within **60 minutes** (or same table session) count as **1 visit**. | `CUSTOMER_INSIGHTS.md` §2 |

---

## 7. Data Capture Requirements (Synced from `CUSTOMER_INSIGHTS.md` §7)

1. **Counter optional phone field** — non-blocking, skipped in 1 tap; stored as `unverified_counter` until WhatsApp-verified.
2. **Receipt QR token** — printed on counter bills to allow retroactive order linking and feedback with zero cashier effort.
3. **Visit grouping fields (`table_session_id` + 60-minute rule)** — prevent multiple orders in one sitting from inflating visit counts.
4. **Menu item `available_from` & availability toggle timestamps** — prevent new or out-of-stock items from being falsely flagged as unpopular.
5. **Cancellation / rejection reason taxonomy** — standardized enum (`customer_cancelled`, `staff_rejected`, `out_of_stock`, `unpaid_timeout`, `delivery_unavailable`, `other`).
6. **Promised ready timestamp (`promised_ready_at`) vs actual `ready_at`** — measures prep-time overruns objectively.
7. **<15-second Feedback entity** — optional link to `order_id`, rating, positive/negative quick-tag chips, optional 1-line suggestion (PII-scrubbed), `is_verified_order` flag.
8. **Granular Consent Log entity** — unbundled purposes (`transactional_whatsapp`, `marketing_opt_in`, `feedback_contact_opt_in`, `live_location_session`), notice version, timestamps, source, withdrawal timestamp.
9. **Owner action feedback** — `useful` / `dismissed` / `done` status on recommended action cards.
10. **Customer data erasure / anonymization workflow** — removes personal identifiers while keeping GST invoice totals and aggregate analytics intact.

---

## 8. Scope Split *(Proposal — Nothing Is Dropped)*

| Area | **First Cafe Trial — Stage 1 (Proposal)** | **Later — Stages 2–4 (Proposal)** |
|---|---|---|
| **Auth & Cafe** | Multi-cafe isolated auth & sessions, roles/staff rights (Customer, Barista, Manager, Owner), cafe profile, hours, pay-at-pickup toggle, tables & QR generation. | Multi-outlet Head Office dashboard, Central Kitchen, Attendance & Payroll (Attendo parity), Task/SOP checklists (Stepwise parity). |
| **Menu** | Categories, products, variants, add-ons, prices, **menu/price versioning** (for offline sync), availability toggles & timestamps, prep times. | Channel/area-specific dynamic pricing, aggregator menu push (Stage 4). |
| **Ordering & Pre-Arrival** | Takeaway, Table QR, Pre-arrival (5-min window, optional foreground live location, **"I've arrived"** button), Direct delivery (mandatory staff acceptance), WhatsApp verification, idempotency, offline pause. | Self-service kiosk, Table reservation manager, custom-domain restaurant website & widgets, Swiggy/Zomato/ONDC/fleet integrations (Stage 4 — partner-approval gated). |
| **Kitchen & POS** | **Kitchen queue screen** (**`Not yet`**, `Queued`, `Preparing`, **one-tap `Ready`**), counter POS billing, offline counter billing + local KOT print + idempotent sync & mismatch flags, basic GST/tax calculation, printed receipt + receipt QR token. | Advanced multi-station KDS (aggregated prep lists, kitchen out-of-stock toggle), Token display TV with voice alerts, Captain ordering app, Wireless waiter calling buttons. |
| **Payments & Billing** | Cash + cafe UPI QR (manual staff verification), separate payment statuses, basic refund records, day-end summary & mismatch review. | Integrated payment gateways/EDC machines, UPI Soundbox, automated order reconciliation, GSTR-1/2/3B exports, e-invoice/e-way bills, Tally/accounting sync. |
| **Customers, Inventory & CRM** | Customer profiles, consent log, optional counter phone, <15-sec feedback capture, manual WhatsApp offer export/list (consented only), erasure/anonymization support. | Full inventory, multi-stage recipes, auto-deduction, low-stock alerts, POs/suppliers, CRM segmentation tags, loyalty & virtual wallet (RBI PPI check), automated WhatsApp/SMS campaigns (Meta/DLT gated). |
| **Analytics & Insights** | Core sales/day-end/item-wise reports, unidentified order share, mutually exclusive `New / Regular / Returning` once data gates clear, peak hours. | Full UX-researcher infographic dashboard, basket combinations, retention cohorts, AI theme grouping & evidence-backed action cards (zero PII to LLMs). |
| **Test UI (D-07)** | Plain test screens built **immediately after** ordering, pre-arrival, and kitchen backend work. | Full responsive Next.js frontend, branding, artwork, animations, polish. |

---

## 9. Conflicts & Tensions Identified with `docs/HANDOFF.md`

| # | Conflict / Tension | Details | Resolution / Status |
|---|---|---|---|
| C-01 | **Frontend timing (`§7.4` vs `§15.7`)** | §7 places functional frontend after all backend modules & testing; §15.7 approves plain test screens right after ordering, pre-arrival, and kitchen backend work. | **Resolved:** §15.7 takes precedence. |
| C-02 | **Full parity vs lean startup (`§9/§13.5` vs `§15.2`)** | §9/§13.5 warn against overengineering and premature enterprise infrastructure; §15.2 sets full Petpooja parity as the goal. | **Resolved via staging:** Stage 1 stays lean for One Bite; full parity is retained across Stages 2–4 (nothing dropped). |
| C-03 | **Pay-at-pickup OFF + manual UPI (`§6` vs `§15.4`)** | §6 states automatic payment confirmation is not implemented (staff verify manually). If a cafe sets `pay_at_pickup = OFF`, online customers must pay before pickup without auto-confirmation — creating manual verification friction per order. | **Flagged (OQ-01):** Proposed default is holding order in `PENDING_ACCEPTANCE` / `PENDING_VERIFICATION` until staff manually confirm UPI. |
| C-04 | **Counter phone capture vs WhatsApp verification (`§15.3` vs `CUSTOMER_INSIGHTS.md`)** | §15.3 says customers verify through WhatsApp when ordering, while counter billing must keep phone optional to avoid slowing staff. | **Clarified:** §15.3 applies to **customer self-service ordering** (web/QR/pre-arrival/delivery), not staff-punched counter walk-ins. **Founder confirmation requested (OQ-02).** |
| C-05 | **Delivery + unpaid-order block (`§6` vs `§15.1`)** | §6 blocks new advance orders when a customer has unsettled unpaid orders; unclear whether direct delivery counts as "advance order" and whether COD/pay-on-delivery is permitted. | **Flagged (OQ-03):** Proposed default treats direct delivery as subject to BR-06. |
| C-06 | **Offline billing stack (`§8` vs `§15.6`)** | §8 picks Node.js/PostgreSQL/Prisma + future Next.js web, but does not specify local browser storage (PWA/IndexedDB) or thermal KOT printing bridge architecture for offline billing devices. | **Deferred to `SYSTEM_ARCHITECTURE.md`:** Needs architectural decision before offline POS milestone. |
| C-07 | **Manual WhatsApp offers (`§6` vs `§15.3`)** | §6 states offers are sent manually by the owner via WhatsApp; §15.3 requires WhatsApp verification for ordering (which depends on Meta WhatsApp Business API / BSP approval & paid messaging). | **Distinguished:** Verification is a transactional dependency (Stage 1); promotional marketing stays manual (BR-13) until Stage 2. |

---

## 10. Open Questions *(Proposed Defaults Are Changeable)*

### Needs Founder Decision
| ID | Question | Proposed Default *(Changeable)* |
|---|---|---|
| **OQ-01** | When **pay-at-pickup is OFF** and auto payment confirmation is not built, how should online customers prove payment? | Order enters `PENDING_ACCEPTANCE` with `PENDING_VERIFICATION`; customer pays cafe UPI QR and optionally enters last 4 digits/UTR; staff confirm manually before moving to `NOT_YET`/`QUEUED`. |
| **OQ-02** | Does **WhatsApp verification (D-03)** apply only to customer self-service orders, and what is the fallback if WhatsApp/BSP delivery fails or a customer has no WhatsApp? | Applies to **self-service only** (counter walk-ins stay 1-tap optional phone). Fallback: customer may still order at the counter. *(Consider SMS OTP fallback only if WhatsApp failure rate is high in trial.)* |
| **OQ-03** | For **direct delivery (D-01)**, can customers pay on delivery (COD/UPI on arrival), what is the staff acceptance timeout, and does BR-06 block unpaid delivery customers? | **Yes**, BR-06 blocks customers with unsettled unpaid orders from placing new delivery orders. Default acceptance SLA warning at **5 minutes** (auto-expire/cancel after **10 minutes** if untouched). Fulfillment uses cafe's own staff/rider in Stage 1. |
| **OQ-04** | How is a cafe detected as **"offline"** (D-06) to pause online ordering, and how should **price mismatches** on offline sync be handled? | Heartbeat timeout **60 seconds** (or manual offline toggle by staff) pauses online ordering. On sync, mismatched offline bills **are saved** (never lose real cash receipts) and create a flagged alert requiring Manager/Owner acknowledgement before day-end close. |
| **OQ-05** | What counts as a **"suspicious" table order (BR-04)** and how long before an uncollected `READY` pre-arrival order becomes `NO-SHOW`? | Suspicious triggers: `>= 3` simultaneous unpaid orders from same table/phone within 15 min, or order value above cafe-configured cap (default **₹2,000**). Pre-arrival grace window: **30 minutes** past window end before staff can mark `CANCELLED (unpaid_timeout)` (still unsettled for BR-06). |
| **OQ-06** | What is the exact **GST configuration** for Stage 1 trial (One Bite)? | Per-cafe tax setting supporting **tax-inclusive** or **tax-exclusive** menu prices, default 5% GST (2.5% CGST + 2.5% SGST) — **confirm with One Bite's CA** before live billing. |

### Changeable Operational Defaults (Can Adjust Later)
| ID | Question | Proposed Default *(Changeable)* |
|---|---|---|
| **OQ-07** | **"Regular"** customer threshold (visits in last 30 days) | `4` visits (configurable per cafe; e.g., `3` for specialty cafes). |
| **OQ-08** | **Unverified counter phones** in segment counts | Track with `unverified_counter` flag; show confidence note & warn Manager if 1 phone appears on >5 unrelated bills/day. |
| **OQ-09** | **Receipt QR validity** for retroactive order linking & feedback | **48 hours** after bill completion. |
| **OQ-10** | **Data deletion SLA & verification** (DPDP) | Verify requester via WhatsApp from the registered number; complete PII anonymization within **15 days** (under statutory 90-day ceiling). |
| **OQ-11** | **Pre-arrival lead-time rule** (when live location is NOT shared) | Auto-promote `NOT_YET` → `QUEUED` at `arrival_window_start - item_max_prep_time - 2 min` buffer (or immediately when customer taps `"I've arrived"`). |
| **OQ-12** | **Offline payment modes** allowed on billing device | Cash and cafe UPI (marked `PENDING_VERIFICATION` or staff-verified locally via phone app/soundbox); no card/gateway until Stage 2. |
