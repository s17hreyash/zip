# .ZIP vs Petpooja — Feature Parity Matrix

> **Status (2026-12-31):** **M0–M7.6 + manual-testing fixes (`add90c6`) are built in code** (status notes added inline below); all other items remain **planned / unbuilt**. Nothing in Petpooja parity is removed or downgraded.
> **Source of truth:** Reconciled against `docs/HANDOFF.md` (§15 founder decisions 2026-12-25 and **§16 complete cafe solution decisions 2026-12-31**), `docs/PRODUCT_REQUIREMENTS.md`, and `docs/DEVELOPMENT_ROADMAP.md`.
> **Dependency rule:** No feature that depends on third-party partner approval, statutory registration, paid service, or dedicated hardware is marked as immediately available. Items whose exact details could not be confirmed on public official pages are marked **Unverified**.

---

## 1. Founder-Approved Decisions (`HANDOFF.md` §15)

These 7 founder-approved decisions (recorded in `docs/HANDOFF.md` §15 on 2026-12-25) drive the parity matrix and proposed staging below, and are reflected in `docs/PRODUCT_REQUIREMENTS.md`.

| # | Decision | Parity / Architecture Impact |
|---|---|---|
| D-01 | Delivery orders are in scope and require staff acceptance. | Direct delivery orders require an explicit staff acceptance step before kitchen preparation. Third-party aggregator delivery stays staged behind partner approval. |
| D-02 | Goal is full feature parity with Petpooja, plus pre-arrival ordering and customer intelligence. Delivery is staged, but nothing is dropped. | Every Petpooja feature in this document is retained in scope across Stages 1–4. |
| D-03 | Customers browse without login and verify through WhatsApp when ordering. | Public menu browsing requires no login; WhatsApp verification gates customer-placed order submission (requires Meta WhatsApp Business API / BSP onboarding). Counter walk-in orders punched by staff do not require verification. |
| D-04 | Pay at pickup is a per-cafe setting. Existing acceptance and unpaid-order rules still apply. | Cafe configuration toggle required. Acceptance and unpaid-order rules from `docs/HANDOFF.md` §6 (BR-04, BR-05, BR-06) remain enforced. |
| D-05 | Arrival: customer selects a 5-minute window. Live location is optional and only while the page is open. Add an "I've arrived" button. Never depend on background GPS. | Differentiator module (not in Petpooja baseline). Uses foreground browser geolocation only when opted in; explicit manual arrival button always available. |
| D-06 | Counter billing and KOT printing must work offline on the billing device, then sync without duplicates. Offline bills use the last synced menu and price version; server checks on sync and flags mismatches. Online ordering pauses while the cafe is offline. | Offline-first billing device storage + idempotent sync + menu/price version check + online-order pause mechanism. |
| D-07 | Plain test screens will be built after ordering, pre-arrival, and kitchen backend work. | UI test harnesses follow ordering/pre-arrival/kitchen backend milestones (supersedes `HANDOFF.md` §7 ordering where they differ); full frontend/branding remains later. |
| **D-12 / D-13** *(2026-12-31)* | **Complete cafe solution (`HANDOFF.md` §16):** keep everything already planned + add (1) Owner dashboard, (2) waiter phone ordering straight to kitchen, (3) manual **Card** payments & day-end split by method, (4) live stock w/ low-stock warnings, (5) expenses w/ categories, (6) vendor bills (paid & pending), (7) staff attendance/shifts/salary, (8) monthly report (best sellers, where money went, profit), and (9) separate **Cashier** & **Kitchen** logins (keeping existing roles). Proposed order: **(a)** card, dashboard, sales report → **(b)** expenses & vendors → **(c)** offline billing, printing, GST, hosting & real WhatsApp (`"Hi"` menu link) → **(d)** live stock, staff, extra logins → rest of plan. | Moves manual `CARD`, Owner dashboard, expenses/vendors, monthly report, live stock, attendance/shifts/salary, and additive `Cashier`/`Kitchen` logins into Phases (a)–(d). Nothing else is removed or downgraded. |

---

## 2. Proposed Build Stages

- **Stage 1 — Core Foundation & Trial (Proposed):** Minimum viable cafe operations needed for a real cafe trial: POS billing, offline counter billing & KOT printing/sync, **simple kitchen queue screen (`Not yet` / `Make now` [`PREPARING`] / one-tap `Ready`)**, menu & pricing versions, tables, QR ordering, takeaway, pre-arrival ordering, direct delivery (with staff acceptance), WhatsApp customer verification, basic GST/tax calculation, cash/UPI payment recording, staff rights, and essential operational reports.
- **Stage 2 — Kitchen, Inventory & Retention (Proposed):** Advanced multi-station KDS (aggregated prep views, kitchen-screen out-of-stock toggles, dedicated mounted display workflows), token management, captain ordering, inventory & recipe auto-deduction, low-stock alerts, purchase orders & suppliers, CRM, feedback, loyalty, virtual wallet, SMS/WhatsApp marketing, payment gateway & soundbox integrations, and customer intelligence (observations vs AI suggestions).
- **Stage 3 — Growth, Multi-Outlet & Compliance (Proposed):** Table reservations, waiter calling, self-service kiosk, restaurant ordering website expansion, central kitchen, multi-outlet head office, Tally/accounting sync, e-invoice & e-way bills, online order reconciliation, dynamic reports, payroll & attendance, and task/SOP management.
- **Stage 4 — External Partner Ecosystem (Proposed, Approval-Gated):** Swiggy, Zomato, ONDC, and external dining/reservation aggregator integrations. **Blocked until partner approvals and commercial agreements are obtained.**

---

## 3. Verification Status Legend

- **Verified:** Confirmed on an official Petpooja domain/portal during research on 2026-12-25.
- **Partially Verified:** Product/capability confirmed, but specific subpage URL, integration depth, API terms, or POS-vs-companion-product scope could not be fully confirmed from public pages.
- **Unverified:** Referenced in summaries or expected for parity, but not independently confirmed on a specific official Petpooja documentation page.

---

## 4. Feature Parity Matrix

### 4.1 Front-of-House, Billing & Kitchen Operations

| Feature | Petpooja Official Source | Verification | .ZIP Module | Proposed Stage | External Dependencies (Approvals, Hardware, Paid Services) |
|---|---|---|---|---|---|
| Restaurant POS / Quick Billing (3-click billing, discounts, split/merge bills, multi-terminal, multi-menu) | https://www.petpooja.com/restaurant-billing-software | Verified | POS & Counter Billing | Stage 1 *(M7.6 implemented: single workspace w/ categories, favourites, search, short codes, `2*CODE` keyboard entry, bill-first-then-settle, cash received/change, split pay, discounts, pre-bill item void/reduce; bill merge & multi-menu not yet built)* | **Hardware:** Billing terminal (PC/tablet), optional cash drawer & receipt printer. |
| Offline Billing & Sync (billing continues without internet, syncs on reconnect) | https://www.petpooja.com/restaurant-billing-software | Verified | POS & Sync | Stage 1 *(Planned M8)* | **None** externally; requires local device storage & idempotent sync. Per D-06, .ZIP pauses online ordering while offline and flags menu/price version mismatches on sync. |
| KOT (Kitchen Order Ticket) & Station-wise Printing (modifiers, add-ons, special notes) | https://www.petpooja.com/restaurant-billing-software | Verified | Kitchen Management | Stage 1 *(M7.6 implemented: incremental KOT rounds printing only new items via browser print 58mm/80mm; direct ESC/POS stays in M9; station-wise multi-printer routing stays in Stage 2)* | **Hardware:** Thermal KOT printer(s) per station (LAN/USB/Wi-Fi). |
| Table & Area Management (floor layouts, live occupancy, running orders, turnover) | https://www.petpooja.com/restaurant-billing-software | Verified | Cafe & Table Management | Stage 1 *(M7.6 implemented: area-grouped table grid, `Free` → `Running` → `Bill printed` → `Paid`, seated duration, running amount, move running bill to free table; visual drag-and-drop floor canvas not built)* | **None** for core software. |
| Captain Ordering App (table-side ordering, sync to POS/KOT, upsell prompts) | https://www.petpooja.com/captain-ordering-app | Verified *(AI upsell detail referenced in video/secondary summary — Unverified)* | POS / Staff Ordering | Stage 2 *(Required under 2026-12-31 complete cafe solution: **waiter phone ordering straight to kitchen screen**; NOT yet built)* | **Hardware:** Android phones/tablets for captains/waiters. **Paid service (if AI upsell used):** LLM/analytics API. |
| Kitchen Queue Screen (`.ZIP` core: **Not yet**, **Make now** [`PREPARING`], one-tap **Ready**) | https://www.petpooja.com/kitchen-display-system *(analogous capability; simplified for cafe trial)* | Verified | Kitchen Management | **Stage 1** *(Built in M5/M7/M7.6: `New order`, `Needs approval`, `Not yet`, `Preparing`, `Ready`, auto-heartbeat `Online`/`Offline`, cancelled item display)* | **Hardware:** Any browser/tablet in kitchen (no proprietary hardware required). |
| Advanced Kitchen Display System (KDS) (multi-station routing, aggregated item prep lists, mark out-of-stock from screen) | https://www.petpooja.com/kitchen-display-system | Verified | Kitchen Management | Stage 2 | **Hardware:** Kitchen-mounted Android/Windows display screens. |
| Token Management System (token display, live order status, voice alerts for ready orders) | https://www.petpooja.com/token-management | Verified | Kitchen / Pickup Display | Stage 2 | **Hardware:** Android TV / display screen with audio output. |
| Self-Service Kiosk (touchscreen ordering, digital pay or pay-at-counter, KDS/POS sync) | https://www.petpooja.com/self-service-kiosk | Verified | Self-Service Ordering | Stage 3 | **Hardware:** Touchscreen kiosk hardware + optional thermal printer/card terminal. **Partner approval/paid service:** Payment gateway for digital kiosk payments. |
| QR Code Scan & Order (table QR digital menu, order from phone, optional waiter/OTP validation) | https://www.petpooja.com | Partially Verified *(exact product subpage URL returned via redirect, not directly resolved)* | Ordering (Web/QR) | Stage 1 | **Hardware:** Printed QR standees per table. **Approval/paid service (per D-03):** Meta WhatsApp Business API / BSP for customer order verification. |
| Wireless / Waiter Calling Device (table button alerts staff via watch/display/app) | https://www.petpooja.com/wireless-calling-device | Verified | Table Service | Stage 3 | **Hardware:** Wi-Fi table calling buttons + receiver watch/display (proprietary or compatible hardware). |
| Table Reservation Manager (walk-ins, phone, web, Zomato Dining/EazyDiner/District sync, queue pre-order, deposits) | https://www.petpooja.com/table-reservation-manager | Verified *(exact third-party dining platform sync terms unverified)* | Reservations | Stage 3 (direct) / Stage 4 (platform sync) | **Partner approval (external sync):** Zomato Dining, EazyDiner, District API/partner onboarding. **Paid service (for deposits):** Payment gateway. |

### 4.2 Inventory, Procurement & Multi-Outlet Operations

| Feature | Petpooja Official Source | Verification | .ZIP Module | Proposed Stage | External Dependencies (Approvals, Hardware, Paid Services) |
|---|---|---|---|---|---|
| Inventory Management (real-time stock tracking, consumption, waste, low-stock alerts) | https://www.petpooja.com/restaurant-inventory-management | Verified | Inventory | **Phase (d) / Stage 2** *(2026-12-31: **live stock with low-stock warnings** pulled into Phase (d) M12 — NOT yet built; full consumption/waste stays Stage 2)* | **None** externally. |
| Recipes & Multi-Stage Recipe Management (ingredient mapping, semi-finished prep items, auto-deduction, ideal vs actual food cost variance) | https://www.petpooja.com/central-kitchen | Partially Verified *(exact food-cost subpage URL not confirmed; formula confirmed via blog/search)* | Inventory & Recipes | Stage 2 | **None** externally. |
| Purchase Orders (PO) (raise/receive POs internally or to external vendors) | https://www.petpooja.com/central-kitchen | Verified | Inventory & Procurement | Stage 2 | **None** externally. |
| Supplier / Vendor Management & Purchase Manager (vendor logs, multi-vendor price comparison e.g. HyperPure/DMart, best-match cart) | https://www.petpooja.com | Partially Verified *(public standalone subpage URL for Purchase Manager not confirmed — appears to operate inside POS dashboard)* | Inventory & Procurement | **Phase (b) / Stage 2–3** *(2026-12-31: **vendor bills — paid & pending** pulled into Phase (b) M7.9 — NOT yet built; vendor comparison stays Stage 3)* | **Partner approval (for live B2B marketplace prices):** Commercial/API access from vendors such as HyperPure, DMart, etc. (Not currently available.) |
| Central Kitchen (commissary hub, outlet stock requests/indents, transfers, surplus/damaged returns) | https://www.petpooja.com/central-kitchen | Verified | Multi-Outlet & Central Kitchen | Stage 3 | **None** externally. |
| Multi-Outlet / Head Office Management (centralized menu control, outlet groups, consolidated owner dashboard) | https://www.petpooja.com | Partially Verified *(no dedicated public subpage URL verified; documented within POS/dashboard materials)* | Cafe Management / Multi-Outlet | Stage 3 | **None** externally (multi-cafe isolation built in from Day 1). |
| Menu Management & Dynamic Pricing (categories, variants, add-ons, channel/area menus, real-time item ON/OFF) | https://www.petpooja.com | Partially Verified *(runs inside merchant admin dashboard; no standalone public product page verified)* | Menu Management | Stage 1 (core) / Stage 3 (aggregator sync & dynamic pricing) | **Partner approval (for aggregator menu push):** Aggregator API onboarding (Stage 4). |

### 4.3 Online Ordering, Aggregators & Reconciliation

| Feature | Petpooja Official Source | Verification | .ZIP Module | Proposed Stage | External Dependencies (Approvals, Hardware, Paid Services) |
|---|---|---|---|---|---|
| Direct Online Ordering (takeaway, pickup, direct delivery) | https://www.petpooja.com/online-ordering | Verified *(path returned via redirect check)* | Order Management | Stage 1 (core takeaway, pre-arrival, direct delivery with staff acceptance per D-01) | **Approval/paid service:** Meta WhatsApp Business API / BSP (for D-03 verification). Optional payment gateway for prepaid online orders. |
| Restaurant Website (branded ordering website, embedded widget, POS sync) | https://www.petpooja.com/restaurant-website | Verified | Customer Web Ordering | Stage 1 (mobile web ordering) / Stage 3 (custom-domain restaurant website & widgets) | **Paid service:** Custom domain/SSL/hosting if white-labelled per cafe. **Paid service:** Payment gateway for online payments. |
| Aggregator Integrations (Swiggy, Zomato, single-screen order inbox, stock toggle sync) | https://www.petpooja.com/online-ordering | Partially Verified *(specific 200+ partner directory and API requirements not verified)* | Integrations / Aggregators | Stage 4 | **Partner approval required (NOT obtained):** Swiggy Partner API, Zomato Partner API, commercial POS integrator agreements, technical certification. Cannot be shipped until approved. |
| ONDC Integration (connect to Open Network for Digital Commerce buyer/seller apps) | https://www.petpooja.com | Partially Verified *(exact ONDC subpage URL and live seller/network terms not verified)* | Integrations / ONDC | Stage 4 | **Partner approval required (NOT obtained):** ONDC network onboarding/certification via Seller NP or direct registration. |
| Last-Mile Logistics Partners (hyperlocal delivery fleets e.g., Shadowfax) | https://www.petpooja.com | Unverified *(search noted these are typically external partners rather than native Petpooja modules)* | Delivery Integrations | Stage 4 | **Partner approval & paid service (NOT obtained):** Courier aggregator/fleet API contract and per-delivery charges. *(Dunzo removed — verified shut down in January 2025.)* |
| Online Order Reconciliation (match aggregator payout sheets vs POS orders, commissions, taxes, discrepancies) | https://www.petpooja.com/online-order-reconciliation | Verified | Payment & Reconciliation | Stage 3 (CSV upload reconciliation) / Stage 4 (automated API sync) | **Partner approval (for automated API sync):** Aggregator settlement API access. **None** for manual payout sheet upload. |

### 4.4 CRM, Loyalty, Feedback & Marketing

| Feature | Petpooja Official Source | Verification | .ZIP Module | Proposed Stage | External Dependencies (Approvals, Hardware, Paid Services) |
|---|---|---|---|---|---|
| Customer Relationship Management (CRM) (unified customer pool, segmentation labels, history, preferences) | https://www.petpooja.com/customer-relationship-management | Verified | Customer Management & CRM | Stage 1 (core profiles) / Stage 2 (segmentation & tags) | **None** externally. Must respect customer consent & personal data protection rules. |
| Loyalty Program (points/cashback rules, expiry, OTP redemption, fraud blocking) | https://www.petpooja.com/restaurant-loyalty-program-virtual-wallet | Verified | CRM & Loyalty | Stage 2 | **Paid service/approval (for OTP redemption):** SMS DLT/gateway or WhatsApp BSP template approval. |
| Virtual Wallet (prepaid balance top-up via Cash/Card/UPI, redemption) | https://www.petpooja.com/restaurant-loyalty-program-virtual-wallet | Verified | CRM & Payments | Stage 2 | **Regulatory check (Unverified):** Legal/RBI PPI (Prepaid Payment Instrument) compliance review for closed-loop single-cafe vs multi-cafe wallet balance. **Paid service:** Payment gateway for online top-ups. |
| Customer Feedback (QR/SMS/app surveys, custom questions, birthdays/anniversaries, third-party review tracking) | https://www.petpooja.com/customer-feedback | Verified | CRM & Feedback | Stage 2 | **None** for QR/web feedback. **Paid service:** SMS/WhatsApp delivery for post-order links. |
| SMS Marketing & Campaigns (promotional/festive blasts, birthday triggers, bill-print coupon triggers, TRAI compliance) | https://www.petpooja.com | Partially Verified *(no standalone SMS marketing subpage URL confirmed)* | CRM & Marketing | Stage 2 | **Approval/registration:** TRAI DLT entity, sender ID (header), and template approvals in India. **Paid service:** SMS gateway per-message fees. |
| WhatsApp E-Bills, Order Notifications & Marketing Campaigns | https://www.petpooja.com | Partially Verified *(search indicates Petpooja relies primarily on third-party partners like Ownchat/WappCloud rather than fully native WhatsApp marketing; exact scope Unverified)* | CRM & WhatsApp Integration | **Phase (c) / Stage 1–2** *(Mock OTP adapter built; real BSP + **`"Hi"` menu link bot** planned Phase (c) M11; e-bills & marketing Stage 2)* | **Partner approval:** Meta WhatsApp Business API / BSP onboarding + Meta message template approvals + customer opt-in consent. **Paid service:** Per-conversation/message fees. |

### 4.5 Payments, Taxes, Compliance & Accounting

| Feature | Petpooja Official Source | Verification | .ZIP Module | Proposed Stage | External Dependencies (Approvals, Hardware, Paid Services) |
|---|---|---|---|---|---|
| Payment Recording & Multi-Mode Checkout (Cash, UPI, Card, split/ledger tracking) | https://www.petpooja.com/restaurant-billing-software | Verified | Payments | **Stage 1 / Phase (a)** *(Cash + UPI + splits built in M6/M7.5; manual **`CARD`** + **Cash/UPI/Card day-end split** planned Phase (a) M7.7 — NOT yet built)* | **None** for manual recording (Cash/external UPI/external card machine). |
| Integrated Payment Gateways & EDC Machines (Petpooja Finance / Pay+: Paytm, Razorpay, Pine Labs, Mosambee, BharatPe) | https://www.petpooja.com | Partially Verified *(standalone public product page URL for Finance/Pay+ not confirmed)* | Payments | Stage 2 | **Partner approval (NOT obtained):** Payment gateway / aggregator / EDC provider merchant & integrator agreements. **Hardware:** EDC card terminals. **Paid service:** Transaction MDR & terminal rental fees. |
| UPI Soundbox Integration (dynamic QR + voice alert e.g., Paytm, Pine Labs) | https://www.petpooja.com | Partially Verified *(exact subpage URL not confirmed)* | Payments | Stage 2 | **Partner approval (NOT obtained):** Soundbox vendor API partnership. **Hardware:** Soundbox device. **Paid service:** Device rental/subscription. |
| GST Billing, HSN & Tax Reports (GSTR-1, GSTR-2, GSTR-3B summaries) | https://www.petpooja.com; https://business.petpooja.com | Partially Verified *(overlap between Petpooja POS and Petpooja Invoice for full GSTR-2/3B depth needs confirmation)* | Billing, Taxes & Reports | Stage 1 (GST calculation & invoice breakdown) / Stage 3 (GSTR export reports) | **Compliance review:** Indian GST rules for restaurant/cafe supply (5% vs 18%, CGST/SGST, composition vs regular). |
| E-Invoice (IRN) & E-Way Bills | https://business.petpooja.com | Partially Verified *(documented mainly under Petpooja Invoice / retail-B2B product; exact native availability inside Petpooja POS for cafes is Unverified)* | Compliance / Invoicing | Stage 3 | **Partner approval & paid service (NOT obtained):** NIC IRP / GSP (GST Suvidha Provider) API integration, credentials, and per-call fees. |
| Tally Accounting Integration | https://www.petpooja.com | Partially Verified *(integration confirmed in search, exact native vs bridge connector and URL not verified)* | Accounting Integrations | Stage 3 | **Software dependency:** Customer TallyPrime license & connector setup (XML export or bridge agent). |
| Zoho Books / External Accounting Sync | https://www.petpooja.com | Unverified *(mentioned generally in search summary; no dedicated official Petpooja page confirmed)* | Accounting Integrations | Stage 3 | **Partner approval / API:** Zoho Books OAuth app / API access & customer subscription. |

### 4.6 HR, Operations, Permissions & Analytics

| Feature | Petpooja Official Source | Verification | .ZIP Module | Proposed Stage | External Dependencies (Approvals, Hardware, Paid Services) |
|---|---|---|---|---|---|
| Payroll & Attendance (Attendo — formerly Petpooja Payroll: biometric/face/mobile check-in, shifts, leaves, overtime, PF/ESIC/PT, payslips) | https://attendohr.com | Verified | Staff / HR & Payroll | **Phase (d) / Stage 3** *(2026-12-31: **staff attendance, shifts & salary** pulled into Phase (d) M13 — NOT yet built; biometric terminals & PF/ESIC/PT filings stay Stage 3)* | **Hardware (optional):** Biometric fingerprint / face-recognition terminals. **Compliance:** PF/ESIC/PT statutory rules vary by Indian state. |
| Task & SOP Management (Stepwise — formerly Petpooja Tasks: daily checklists, proof/status updates, multi-outlet reports) | https://tasksdashboard.petpooja.com | Verified | Operations & Tasks | Stage 3 | **None** externally. |
| Staff Rights, Role-Based Access & Leakage Panel (per-user permissions, restricted voids/discounts/reprints, audit logs) | https://www.petpooja.com | Partially Verified *(standalone public product URL not confirmed; documented in Petpooja resources)* | Auth, RBAC & Audit | **Stage 1 / Phase (d)** *(`OWNER`/`MANAGER`/`BARISTA_STAFF` + permission overrides + audit logs built in M1/M2/M7.6; separate additive **`Cashier`** & **`Kitchen`** logins planned Phase (d) M14 — NOT yet built)* | **None** externally. |
| Standard Business & Operational Reports (day-end closing, item-wise sales, hourly/channel/payment/staff sales, inventory & tax) | https://www.petpooja.com | Partially Verified *(exact list of all 80–100+ reports is not published in a single verified public catalog)* | Analytics & Reports | **Phase (a)–(b) / Stage 1–2** *(Day-end preview/close built in M6; **Owner dashboard**, **expenses w/ categories**, and **Monthly report: best sellers / where money went / profit** planned Phases (a) M7.8 & (b) M7.9 — NOT yet built)* | **None** externally. |
| Dynamic Reports & Multi-Outlet Owner App/Dashboard (custom visualizations, exports, mobile monitoring) | https://www.petpooja.com | Partially Verified *(exact Dynamic Reports and Merchant App feature parity list not verified publicly)* | Analytics & BI | Stage 3 | **None** externally. |
| App Marketplace (150+ third-party integrations ecosystem) | https://www.petpooja.com/app-marketplace | Verified *(full catalog of individual partners not audited)* | Integrations Framework | Stage 4 | **Partner approvals:** Case-by-case per partner. |

---

## 5. .ZIP Differentiators (Beyond Petpooja Baseline)

These capabilities are **not** part of Petpooja's core public baseline as verified above and represent .ZIP's stated differentiation:

| Feature | Decision Ref | .ZIP Module | Proposed Stage | External Dependencies |
|---|---|---|---|---|
| **Pre-Arrival Ordering** (customer selects 5-minute arrival window; optional foreground live location while page is open; manual "I've arrived" button; no background GPS) | D-05 | Ordering & Kitchen Scheduling | Stage 1 | **None** required for core window + "I've arrived" flow. Optional paid map/distance API only if visual ETA/distance is added later. |
| **Customer Intelligence & AI Recommendations** (strictly separates factual observations from AI-generated business suggestions) | D-02 | Analytics & Business Intelligence | Stage 2 (observations) / Stage 3 (AI suggestions) | **Paid service (for AI suggestions):** LLM API provider + cost/privacy controls (no PII sent unnecessarily). |
| **Offline-First Menu Version Reconciliation** (offline bills record menu/price version used; server checks on sync and flags mismatches; online ordering pauses while cafe is offline) | D-06 | POS, Sync & Menu | Stage 1 *(Planned M8 — Phase (c); NOT yet built)* | **None** externally. |
| **Expenses & Profit Visibility** (expenses w/ categories, vendor bills paid & pending, Owner dashboard today's sales/expenses/profit/hourly/top items, Monthly report best sellers/where money went/profit) | D-12 *(2026-12-31)* | Finance, Expenses & Dashboard | **Phases (a)–(b)** *(M7.8–M7.9; NOT yet built)* | **None** externally. |

---

## 6. Unverified Items & Research Gaps

The following items could **not** be fully verified from publicly accessible official Petpooja pages during this pass and must be checked manually (e.g., via product demo or partner docs) before implementation commitments:

1. **Exact Petpooja URLs / standalone availability:** Some modules (`QR Scan & Order`, `Purchase Manager`, `Dynamic Reports`, `Petpooja Finance / Pay+`, `Soundbox`, `ONDC`, `SMS Marketing`, `Leakage Panel / Staff Rights`, `Multi-Outlet Head Office`) operate inside merchant dashboards or returned search redirects rather than directly verified public feature URLs.
2. **Exact list of 80–100+ reports** claimed by Petpooja (individual report schemas, filters, and export formats).
3. **POS vs Invoice boundary:** Whether `GSTR-2/3B`, `e-invoice (IRN)`, and `e-way bills` are available natively inside Petpooja POS for cafes or require the separate `Petpooja Invoice` (`business.petpooja.com`) product.
4. **WhatsApp native vs partner scope:** Exact split between native Petpooja messaging features and third-party partners (e.g., Ownchat, WappCloud) for e-bills, order status, marketing, and ordering.
5. **Zoho Books & accounting connectors:** Whether Zoho Books integration is native, CSV-based, or third-party middleware; exact TallyPrime sync protocol (API/XML/desktop bridge).
6. **Aggregator & marketplace partner requirements:** Exact API contracts, certification steps, commercial fees, and revenue-share rules for Swiggy, Zomato, ONDC, Zomato Dining, EazyDiner, District, HyperPure, DMart, and Shadowfax. *(Note: Dunzo was checked on 2026-12-25 and confirmed shut down in January 2025; removed from scope.)*
7. **Pricing & add-on bundling:** Which Petpooja modules are included in the base plan versus sold as paid add-ons (affects competitive positioning, not backend design).
8. **AI upselling in Captain App:** Mentioned in secondary/video search results, not confirmed on the official feature text retrieved.
9. **Virtual Wallet regulatory scope (India):** RBI Prepaid Payment Instrument (PPI) rules for closed-loop single-cafe vs multi-outlet stored-value wallets require legal verification before Stage 2.
10. **Full 150–200+ marketplace catalog:** Individual partner entries on `https://www.petpooja.com/app-marketplace` were not exhaustively enumerated.
