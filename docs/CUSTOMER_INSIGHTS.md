# .ZIP — Customer Insights & Intelligence Dashboard Specification

> **Status:** Planning baseline (documentation only; nothing implemented).
> **Source of truth:** Aligned with `docs/HANDOFF.md` (including §4, §6, and §15 decisions dated 2026-12-25) and `docs/PRODUCT_REQUIREMENTS.md`. Proposed metric thresholds and capture defaults are explicitly marked as **Changeable Proposals**. Section 7 lists the capture steps synced into `docs/PRODUCT_REQUIREMENTS.md`.

---

## 1. Purpose & Design Principles

The Customer Insights dashboard is designed to give a non-technical independent cafe owner the clarity a **UX researcher** would present — not a wall of spreadsheets.

1. **Honest denominators:** Counter orders without an identified customer must never distort customer counts, retention, or repeat rates. Every customer-level metric is computed strictly over **identified customers** and displayed alongside the **Unidentified Order Share** (Section 4).
2. **No misleading early charts:** Small sample sizes produce fake trends. Every metric has a **minimum data gate** and shows a clear progress/empty state until reached.
3. **Strict evidence labelling:** Every card, insight, and action carries one of four visible labels (Section 5) so owners never confuse a raw sales fact with a model-generated idea.
4. **Cafe-level data isolation:** All metrics, feedback, and customer segments are scoped strictly to a single cafe (`cafe_id`). No customer identity or behavioral insight leaks across cafes.
5. **India-first, fast operations:** Capture steps must never add friction to counter queues or force app downloads.

---

## 2. Customer Segment Definitions *(Mutually Exclusive — Exact Evaluation Order)*

Computed **per cafe** using completed (non-cancelled, non-refunded-in-full) orders linked to an identified customer (verified phone via WhatsApp for customer-placed orders, or optionally entered at the counter). Orders are first grouped into **visits** using the **60-minute rule** below.

For every unique identified customer who has at least 1 completed visit in the selected reporting period, evaluate their segment in this **exact order** (first match wins — segments are 100% mutually exclusive and sum to 100%):

| Check Order | Segment | Exact Definition | Example / Notes |
|---|---|---|---|
| **1** | **New** | First-ever completed visit falls within the selected reporting period **AND** total lifetime completed visits so far `== 1`. | A customer visiting for the very first time this month and not yet back. |
| **2** | **Regular** | `>= 4` completed visits in the trailing **30 days** *(per-cafe configurable; default = `4` visits — Changeable Proposal)*. | Evaluated *after* New, so someone with 4+ visits in their first 30 days is classified as **Regular**. |
| **3** | **Returning** | **Everyone else** (i.e., any identified customer active in the period who is neither `New` nor `Regular`). | Covers customers with 2–3 visits in 30 days, or a past customer returning after >30 days. |
| *(Optional sub-label)* | **At-Risk / Lapsed** | Previously `Returning` or `Regular`, with **no completed visit in the last 30 days** (at-risk) or **60 days** (lapsed). | Helpful for win-back actions in Stage 2 CRM; shown separately so the primary 3-way split always sums to 100%. |
| *(Excluded)* | **Unidentified** | Completed order with **no linked customer phone/ID** (e.g., quick cash/UPI counter walk-in where phone was skipped). | **Excluded** from customer count, visit frequency, and retention denominators; shown separately in Metric #1. |

> **60-Minute Visit Grouping Rule:** Group multiple completed orders by the same identified customer within a **60-minute window** *(or within the same dine-in table session, even if the sitting lasts longer than 60 minutes)* into **1 visit** everywhere in .ZIP (customer segments, visit frequency, retention, and reports). For example, ordering a coffee at 10:00 AM and a cookie at 10:40 AM counts as **1 visit**, not 2.

---

## 3. Metric Specifications

All metrics default to a selectable date range (e.g., Last 7 / 30 / 90 days) unless otherwise stated. Minimum data gates below are **Proposals** designed to prevent misleading noise.

### 3.1 Audience, Identification & Loyalty

#### Metric 1 — Share of Unidentified Orders
- **Label:** `Observed Fact`
- **Owner question:** *"How many of my orders can I actually learn from, and how many are completely anonymous?"*
- **Exact calculation:**
  $$\text{Unidentified Order Share (\%)} = \frac{\text{Completed orders with } \text{customer\_id IS NULL}}{\text{Total completed orders in period}} \times 100$$
  (Also show complementary `Identified Order Share = 100 - Unidentified Order Share`.)
- **Data required & capture moment:** `order.id`, `order.customer_id` (nullable), `order.channel`, `order.status`, `order.completed_at`. Captured at **order creation / completion** (counter billing, QR, pre-arrival, takeaway, delivery).
- **Minimum data gate:** **10 completed orders** in the selected period. Otherwise show: *"Need at least 10 completed orders to measure identification rate (X/10 collected)."*
- **Suggested chart type:** **Horizontal stacked bar / meter** (Identified vs Unidentified %) paired with a **channel breakdown strip** (e.g., Counter vs QR vs Pre-arrival vs Delivery) so the owner sees *where* anonymous orders happen.

#### Metric 2 — New vs Returning vs Regular Customers
- **Label:** `Observed Fact` *(using approved segment definitions)*
- **Owner question:** *"Who is visiting me right now — mostly first-timers, occasional visitors, or regulars?"*
- **Exact calculation:** Over **unique identified customers** with at least 1 completed **visit** (60-minute grouping rule) in the selected period, evaluated strictly in order **`New` → `Regular` → `Returning`** (Section 2):
  - `New % = (Unique New customers in period / Total unique identified customers in period) × 100`
  - `Regular % = (Unique Regular customers in period / Total unique identified customers in period) × 100`
  - `Returning % = (Unique Returning customers in period / Total unique identified customers in period) × 100`
  (Also display raw counts and an info badge: *"Based on X% of orders with an identified customer."*)
- **Data required & capture moment:** `order.customer_id`, `order.completed_at`, `order.status` (per-cafe history across all time for prior-visit check). Captured at **order completion** once customer identity is linked (WhatsApp verification for online/QR/delivery, optional phone at counter).
- **Minimum data gate:** **30 identified orders AND 15 unique identified customers**, plus at least **14 days** of cafe order history (for *Regular* detection, require **30 days** of history; before 30 days, display only *New vs Returning* with a badge *"Regulars unlock after 30 days of data"*). Otherwise show a progress card: *"Collecting customer history — X/15 identified customers so far."*
- **Suggested chart type:** **Donut chart** (or **3-segment proportional bar**) with count + % labels and a subtle note displaying the Unidentified Order Share.

#### Metric 3 — Visit Frequency
- **Label:** `Observed Fact`
- **Owner question:** *"How often does an average repeat customer actually come back in a month?"*
- **Exact calculation:**
  - Group each identified customer's completed orders into **visits** using the **60-minute window** *(or same dine-in table session)* = 1 visit.
  - $$\text{Average Monthly Visits} = \frac{\text{Total visits by identified customers in 30 days}}{\text{Unique identified customers in 30 days}}$$
  - Also compute **distribution buckets**: `1 visit`, `2 visits`, `3–4 visits`, `5+ visits` (shows skew better than mean alone).
- **Data required & capture moment:** `order.customer_id`, `order.table_session_id` (if dine-in), `order.created_at`, `order.status`. Captured at **order creation & completion**.
- **Minimum data gate:** **30 days** of history AND **20 unique identified customers**. Otherwise show: *"Visit frequency unlocks after 30 days and 20 identified customers (currently X days, Y customers)."*
- **Suggested chart type:** **Histogram / vertical bar chart** of visit buckets (`1`, `2`, `3–4`, `5+`) with a single hero KPI card showing the median/average.

#### Metric 4 — Customer Retention (Repeat Rate & Cohort Retention)
- **Label:** `Statistical Pattern` *(cohort retention)* / `Observed Fact` *(simple 30-day repeat rate)*
- **Owner question:** *"Of the new customers who tried us last month, how many came back?"*
- **Exact calculation:**
  - **30-day Repeat Rate (simple):**
    $$\text{30-Day Repeat Rate (\%)} = \frac{\text{Customers whose 1st order was } [T-60, T-30] \text{ and who completed } \ge 1 \text{ more visit within 30 days}}{\text{Total identified customers whose 1st order was } [T-60, T-30]} \times 100$$
  - **Monthly Cohort Retention (richer view):** For each acquisition month `M`, track `%` of that cohort who completed ≥1 visit in `M+1`, `M+2`, `M+3`.
- **Data required & capture moment:** `customer.first_completed_order_at` (per cafe), `order.customer_id`, `order.completed_at`, `order.status`. Captured automatically from **completed orders**.
- **Minimum data gate:**
  - **Simple 30-day repeat rate:** **60 days** of data AND **20 customers** in the cohort window.
  - **Cohort grid:** **>= 2 full months** of history AND **>= 15 identified customers per displayed cohort row**.
  - Otherwise show: *"Retention takes time to observe cleanly — unlocks once we have 60 days of history and 20+ new identified customers."*
- **Suggested chart type:** **Hero KPI card + sparkline** for 30-day Repeat Rate; **compact cohort heatmap table** (rows = first-visit month, columns = Month 1 / 2 / 3) once data matures.

---

### 3.2 Ordering Behavior & Timing

#### Metric 5 — What People Order (Popular & Unpopular Items)
- **Label:** `Observed Fact`
- **Owner question:** *"Which drinks and dishes drive my sales, and which ones barely move?"*
- **Exact calculation:** For each active menu item (and category):
  - `Units Sold = SUM(order_item.quantity)` across completed orders
  - `Revenue Contribution = SUM(order_item.line_total_after_item_discount)`
  - `Order Share (%) = (Completed orders containing item / Total completed orders) × 100`
  - **Popular:** Top 5 by `Units Sold` (and toggle for `Revenue`).
  - **Unpopular / Slow Movers:** Bottom 5 *active* items that were **available for sale >= 14 days** in the period (excludes newly launched or frequently out-of-stock items).
- **Data required & capture moment:** `order_item.product_id`, `variant_id`, `quantity`, `line_total`, `menu_item.available_from`, `availability_toggle_logs` (so out-of-stock time isn't mistaken for low demand). Captured at **order creation** and **menu availability toggle**.
- **Minimum data gate:** **50 completed orders** in the period for Top 5; **100 completed orders AND >= 14 days on menu** before labelling anything "Unpopular". Otherwise show Top items ranked with a badge *"Early signal — X orders so far"* and suppress the "Unpopular" list.
- **Suggested chart type:** **Horizontal bar chart** (Top 5) + compact **"Watchlist / Slow Movers" table** with units sold and days available.

#### Metric 6 — Item Combinations (Frequently Bought Together)
- **Label:** `Statistical Pattern`
- **Owner question:** *"What do customers naturally order together (good candidates for combos or upsells)?"*
- **Exact calculation:** Over completed orders containing **>= 2 distinct items**:
  - **Pair Count:** number of orders containing both item A and item B.
  - **Support (%):** `(Orders with A & B / Total completed orders) × 100`
  - **Confidence (A → B, %):** `(Orders with A & B / Orders with A) × 100`
  - **Lift:** `Support(A & B) / (Support(A) × Support(B))` — only surface pairs with `Lift > 1.2` *(Proposal)* so universally popular items (e.g., water) don't dominate every pair.
- **Data required & capture moment:** `order.id`, `order_item.product_id` for all completed orders (works for **both** identified and unidentified orders!). Captured at **order creation / completion**.
- **Minimum data gate:** **100 multi-item completed orders** AND each surfaced pair must appear in **>= 10 orders** with `Lift > 1.2`. Otherwise show: *"Need 100+ multi-item orders to detect reliable pairings (X/100 collected)."*
- **Suggested chart type:** **Ranked pair cards** (e.g., *"Iced Latte + Almond Croissant — ordered together 34 times, 38% of Croissant orders"*) or a simple **small-multiple matrix** for owners who expand details.

#### Metric 7 — Peak Business Times (Day & Hour Heatmap)
- **Label:** `Observed Fact`
- **Owner question:** *"When are we busiest and quietest, so I can plan staff shifts and prep?"*
- **Exact calculation:** Bucket completed orders by local cafe timezone `(day_of_week, hour_of_day)` using `order.created_at` (for walk-in/QR) and `order.scheduled_arrival_window_start` (for pre-arrival — also allow toggle between *Order Placed Time* and *Kitchen Load Time*).
  - Compute **Average orders per slot** = `Total orders in (day, hour) / Number of occurrences of that day in period`
  - Also allow switching metric to **Revenue** and filtering by **Channel** (Counter / QR / Pre-arrival / Delivery).
- **Data required & capture moment:** `order.created_at`, `order.scheduled_arrival_window_start`, `order.channel`, `order.total_amount`, `cafe.timezone`. Captured at **order creation**.
- **Minimum data gate:** **14 days** of operations (2 occurrences of each weekday) AND **>= 70 completed orders**. Otherwise show a simple hourly bar chart (ignoring day-of-week) with badge *"Weekday heatmap unlocks after 14 days."*
- **Suggested chart type:** **7 × Operating-Hours Heatmap** (darker shade = higher average orders) + 1-line callout highlighting the #1 peak slot and #1 quietest slot.

#### Metric 8 — Customer Preferences (Customisations, Add-ons & Ordering Mode)
- **Label:** `Observed Fact` (aggregate counts) / `Statistical Pattern` (segment differences)
- **Owner question:** *"How do people like their orders made (milk type, sugar, size, ice, dine-in vs takeaway vs pre-arrival)?"*
- **Exact calculation:**
  - **Customisation share:** `(Orders/items choosing option X / Total orders/items where that modifier group was available) × 100` (e.g., Oat Milk = 28% of Milk choices).
  - **Channel share:** `(Completed orders in channel C / Total completed orders) × 100`.
  - **Individual preference profile (for CRM, Stage 2):** Item/modifier combination selected `>= 2` times by the same identified customer (labelled *"Likely regular choice"*).
- **Data required & capture moment:** `order_item_modifiers` (modifier group, selected option), `order.channel`, `order.customer_id` (optional for aggregate, required for individual). Captured at **order creation** (item customisation selection).
- **Minimum data gate:** **50 orders** where a modifier group applies before showing `%` share; for individual preference badges, **>= 3 identified orders** by that customer. Otherwise show raw counts (*"12 orders so far — percentages unlock at 50"*).
- **Suggested chart type:** **100% horizontal stacked bars** (one slim bar per modifier group: Milk, Size, Sugar/Sweetness, Channel) + callout chip for top choice.

---

### 3.3 Voice of the Customer (Qualitative Insights)

#### Metric 9 — Likes (What Customers Appreciate)
- **Label:** `Customer Feedback` (direct taps & quotes) / `AI Suggestion` (if auto-summarized themes)
- **Owner question:** *"What do customers genuinely love about us that we should keep doing?"*
- **Exact calculation:**
  - **Tag counts:** `SUM(feedback_tags where sentiment = 'positive' and tag = T)` and `% of total feedback responses`.
  - **Top quotes:** Recent verbatim comments tied to ratings `>= 4/5` (or 👍) — **only** shown with customer consent/anonymization (no phone numbers displayed in dashboard cards).
  - **Theme summary (Stage 2/3, optional AI):** Clustered recurring words/topics with exact count of supporting responses.
- **Data required & capture moment:** `feedback.rating`, `feedback.tags[]` (pre-set tap chips like *Great coffee*, *Fast service*, *Cozy vibe*, *Friendly staff*, *Fresh food*), `feedback.comment` (optional short text), `feedback.order_id` (optional), `feedback.created_at`. Captured via **<15-second post-order feedback flow** (Section 4.2).
- **Minimum data gate:** **15 feedback responses** before showing `%` breakdowns; fewer than 15 shows raw count chips and individual anonymized notes (*"Early feedback — 6 responses so far"*).
- **Suggested chart type:** **Tag frequency pill bar / horizontal bar chart** + scrollable **2–3 anonymized quote cards**.

#### Metric 10 — Complaints & Friction Points
- **Label:** `Customer Feedback` (direct taps & quotes) / `Observed Fact` (operational complaints like late orders/cancellations)
- **Owner question:** *"What is frustrating customers right now that I should fix first?"*
- **Exact calculation:**
  - **Feedback complaint tags:** `SUM(feedback_tags where sentiment = 'negative' and tag = T)` and `% of total feedback responses` + trend vs prior period.
  - **Operational friction metrics (non-survey):**
    - `Cancellation Rate (%) = (Cancelled orders / Total placed orders) × 100` (split by reason: customer cancelled, staff rejected, out of stock, unpaid timeout)
    - `Prep Time Overrun Rate (%) = (Orders taking > promised prep time / Completed orders) × 100`
- **Data required & capture moment:** `feedback.tags[]` (*Long wait*, *Too expensive*, *Wrong order*, *Cold/taste off*, *Out of stock*, *Cleanliness*, *Hard to order*), `feedback.comment`, `order.cancellation_reason`, `order.promised_ready_at`, `order.ready_at`. Captured at **feedback flow**, **order cancellation/rejection**, and **kitchen "ready" status transition**.
- **Minimum data gate:**
  - Feedback complaints: Show **individual urgent negative items immediately** (so owners don't miss a real problem!), but gate `%` trend charts at **>= 15 feedback responses**.
  - Cancellation / overrun rates: **>= 30 placed/completed orders**.
- **Suggested chart type:** **Ranked horizontal alert bars** (red/amber severity only when repeated) paired with **verbatim quote drawer** + separate **Operational Issues mini-cards** (cancellations, prep overruns).

#### Metric 11 — Customer Suggestions & Feature/Menu Requests
- **Label:** `Customer Feedback` (verbatim/tags) / `AI Suggestion` (grouped themes)
- **Owner question:** *"What are customers wishing we had on the menu or in the cafe?"*
- **Exact calculation:** Count of feedback entries tagged *"Wish we had..."* or containing an optional suggestion note; grouped manually by staff tags or optionally clustered by AI (always linking back to the exact count and sample anonymized quotes).
- **Data required & capture moment:** `feedback.suggestion_text` (optional single line), optional quick-tag chips (*More vegan/dairy-free*, *Sugar-free options*, *More seating/plugs*, *Faster pickup*, *Combo meals*). Captured at **feedback flow** (only revealed after rating or on tap).
- **Minimum data gate:** Always show raw count & up to 5 latest anonymized suggestions once **>= 1** exists; suppress AI-grouped themes until **>= 10 suggestion entries** exist.
- **Suggested chart type:** **Inbox-style card list** (tagged, filterable, mark-as-reviewed by owner) with **count badges** once grouped.

---

### 3.4 Recommended Business Actions

#### Metric 12 — Recommended Business Actions
- **Label:** `AI Suggestion` *(or `Statistical Pattern` when strictly rule-based template — e.g., low-stock or high-pair combo rule)*
- **Owner question:** *"Given everything above, what 1–3 concrete things should I try this week?"*
- **Exact calculation:** Generated from **verified underlying metrics** (never invented from thin air). Example triggers:
  - *Combo suggestion:* Item pair has `>= 10` co-occurrences and `Lift > 1.2`.
  - *Slow-mover review:* Item available `>= 14 days` with orders in bottom 10% and zero/low positive feedback.
  - *Peak staffing:* Single hour exceeds `1.5×` average hourly orders across 2+ consecutive weeks.
  - *Pre-arrival / wait fix:* `Long wait` feedback tag `>= 5` times OR prep overrun rate `> 20%`.
  - **Mandatory evidence block on every action card:**
    1. **What we noticed** (linked exact metric + sample size + date range)
    2. **Why it matters** (plain-language UX/business rationale)
    3. **Suggested action** (small, reversible test — e.g., *"Try a ₹X Iced Latte + Croissant morning combo for 2 weeks"*)
    4. **Confidence badge** (`Low` / `Medium` / `High` based on sample size & consistency)
    5. **Owner feedback buttons:** `Useful` / `Dismiss` / `Done` (tracks whether recommendations actually help).
- **Data required & capture moment:** Aggregated outputs of Metrics 1–11 (strictly **no raw customer PII** — phone numbers, names — ever passed to an external AI/LLM service).
- **Minimum data gate:** Suppress a recommendation unless **its specific underlying metric has already cleared its own minimum data gate**. At launch, show at most **3 action cards** at a time (never overwhelm a busy cafe owner). If nothing passes, show: *"No strong action signals yet — keep taking orders and collecting quick feedback."*
- **Suggested chart type:** **Action Cards** (compact, max 3 visible, each with an expandable *"See evidence"* drawer showing the exact numbers/quotes behind it).

---

## 4. Operational Capture Flows

### 4.1 Optional Phone Capture at Counter Billing (Zero Queue Slowdown)
Goal: Lower the **Unidentified Order Share** (Metric #1) without adding friction for baristas during rush hour.

1. **Never mandatory at the counter:** Cash/UPI counter bills complete in 1 tap with **no phone number required**.
2. **Optional, single-field prompt:** A small optional `+91` phone field appears **alongside** (never blocking) the `Complete / Print Bill` action — or on the **customer-facing secondary display / QR slip** if available.
3. **One-second target interaction:**
   - Barista only asks when the queue is calm or the customer asks for a digital bill/WhatsApp update: *"Number for a WhatsApp bill or quick reorder?"*
   - Entering 10 digits links the order to a cafe-local customer profile (creating a soft/unverified counter record until WhatsApp-verified, flagged `phone_verification_status = unverified_counter`).
   - **Never ask for name, email, or birthday at the counter.**
4. **QR on printed receipt (zero barista time):** Every printed receipt includes a small QR code (*"Scan to get your order updates / share a 10-sec review"*). If the customer scans and verifies on WhatsApp, that receipt's order links to their profile retroactively — reducing unidentified orders with **zero** cashier effort.
5. **Consent separation:** Capturing a phone number to send a **bill/receipt** does **not** opt the customer into marketing messages (Section 6).
6. **Offline mode rule (aligned with Decision D-06):** While offline, staff can still skip phone or record it locally with the offline bill; no WhatsApp message is attempted until connectivity returns and sync succeeds.

### 4.2 Feedback Flow Under 15 Seconds
Goal: High response rate without nagging or long forms.

- **Entry points:** (a) Post-order screen after QR/pre-arrival/delivery order is marked `ready`/`completed`, (b) small QR on printed receipt / table tent, (c) optional WhatsApp thank-you link (Stage 2, **only** if consented/transactional allowed — check Meta policy).
- **No login required** when opened from a signed order-specific token link.
- **Step 1 (~3 seconds) — One tap rating:**
  - Prompt: *"How was your order?"*
  - 3–5 large tap targets (e.g., `Loved it` / `Okay` / `Not great`, or 1–5 stars). **Auto-advances immediately on tap.**
- **Step 2 (~5 seconds) — Dynamic quick tags (max 2–3 taps):**
  - If positive: *Great taste* · *Fast service* · *Friendly staff* · *Fair price* · *Cozy vibe*
  - If neutral/negative: *Long wait* · *Taste off* · *Wrong order* · *Pricey* · *Out of stock* · *Hard to order*
  - Single-tap multi-select chips. No typing needed.
- **Step 3 (~5 seconds, optional) — One-line note / suggestion:**
  - Collapsible single input: *"Anything we should add or fix? (optional)"* (140–200 char cap).
  - Big **`Done`** button right beneath Step 2 chips so customers can finish in **< 8 seconds** without typing a word.
- **Anti-spam & integrity:** One feedback submission per `order_id` token; anonymous feedback allowed for receipt QR if not linked (flagged `is_verified_order = true/false`).

---

## 5. Evidence & Label Taxonomy

Every dashboard widget, insight banner, and recommendation card **must** display one of these four distinct labels (never blended silently):

| Label | Meaning | Visual Cue *(for later UI)* | Example |
|---|---|---|---|
| **`Observed Fact`** | Directly counted from POS, order, payment, or kitchen timestamps. Deterministic and auditable. | Solid neutral badge + date range + denominator | *"42% of completed orders this month were placed between 5 PM and 8 PM (n = 310 orders)."* |
| **`Customer Feedback`** | Directly submitted by customers via ratings, chips, or verbatim comments. | Speech-bubble badge + response count | *"11 of 28 feedback responses tagged 'Long wait' (last 30 days)."* |
| **`Statistical Pattern`** | Derived relationship, cohort calculation, or co-occurrence trend across historical data. | Trend/chart badge + sample size + threshold note | *"Iced Latte and Croissant appeared together in 24 orders (Lift: 1.6x, n = 140 multi-item orders)."* |
| **`AI Suggestion`** | Generated interpretation, theme summary, or recommended business action. **Never presented as a fact.** | Sparkle/outline badge + **"Proposed action"** tag + **mandatory Evidence drawer** | *"Consider testing a morning coffee + pastry combo."* → *Evidence: Pair count 24, Lift 1.6x, 7–11 AM.* |

> **Hard rule:** An `AI Suggestion` **cannot** be rendered without its expandable **Evidence** block showing the exact underlying `Observed Fact`, `Customer Feedback`, or `Statistical Pattern` records (counts, date window, confidence level).

---

## 6. Consent, Data Deletion & Indian Data Protection Checks

> **Not legal advice.** India's **Digital Personal Data Protection (DPDP) Act, 2023** and the **DPDP Rules (notified November 13, 2025, phased general compliance deadline May 13, 2027)** apply to cafes and platforms collecting customer phone numbers, preferences, feedback, and order history. Requirements below must be reviewed by Indian legal counsel before public launch.

### 6.1 Consent Design in .ZIP
1. **Separate, unbundled consent flags per purpose** (per DPDP Act Section 6 — never bundle marketing with ordering or receipts):
   - `transactional_whatsapp`: Needed strictly to verify the customer and send order status / digital receipt (per Decision D-03).
   - `marketing_opt_in`: Separate unchecked toggle for offers, promotions, loyalty reminders, and campaigns. Defaults to **OFF**.
   - `feedback_contact_opt_in`: Optional consent if follow-up messages are sent post-visit.
   - `live_location_session`: Browser foreground permission requested **only** when the customer opts into live arrival sharing (per Decision D-05), never stored persistently after order completion.
2. **Clear, plain-language notice:** Before storing a phone number for ordering or marketing, show a concise notice stating *what* is collected (phone number, order history, optional feedback), *why* (order updates, receipts, optional cafe insights), *who* holds it (the cafe + .ZIP as platform provider), and *how* to withdraw consent or request deletion.
3. **Consent audit log:** Store `consent_type`, `granted` (bool), `notice_version`, `captured_at`, `source` (`web_qr`, `whatsapp`, `counter`), and `withdrawn_at`.

### 6.2 Customer Data Deletion (Right to Erasure) & Anonymization
1. **Customer-initiated deletion:** Provide a simple flow (e.g., WhatsApp keyword or web link) to withdraw consent and request deletion of personal data from a cafe's profile.
2. **Order & accounting integrity without PII:** Tax/GST invoices and aggregate revenue counts **cannot** simply vanish if statutory tax retention requires keeping financial records. Therefore:
   - Delete/scrub direct identifiers (`phone`, `name`, `free-text comments containing PII`, `location samples`) from the customer record.
   - Replace `order.customer_id` reference with an anonymized/tombstoned key so historical aggregate sales totals, item counts, and GST ledgers remain intact — **without** being able to re-identify the person.
3. **Feedback privacy:** Never show customer phone numbers or full names in insight quote cards. Automatically strip/mask accidental phone numbers or emails entered inside free-text feedback comments before storing/displaying.
4. **AI / LLM privacy rule:** Never send phone numbers, names, order IDs linked to identity, or raw PII to third-party AI/LLM providers when generating themes or suggestions. Only send **anonymized aggregates** or **PII-scrubbed feedback snippets** — and disclose external processing in the privacy notice.

### 6.3 Specific Indian Legal / Regulatory Checks Required Before Launch
- [ ] **DPDP Role Split:** Clarify whether each cafe is the **Data Fiduciary** and **.ZIP** is the **Data Processor** (or joint fiduciary for cross-cafe features), and draft corresponding Data Processing Terms in cafe onboarding agreements.
- [ ] **DPDP Rules (Nov 2025) Retention & Notice Compliance:** Confirm required notice format, languages (English + regional languages where applicable), retention limits for inactive customer profiles, and automatic purge schedules ahead of the May 13, 2027 enforcement milestone.
- [ ] **Right to Erasure & Backups:** Confirm timeline for honoring erasure requests (and how database backups/logs handle deleted PII).
- [ ] **Grievance Redressal (DPDP Section 13 / Rule 14):** Confirm published Grievance Officer / contact details and internal response SLA (statutory ceiling reported as 90 days; aim far faster, e.g., 7–15 days).
- [ ] **Data Breach Notification:** Confirm reporting procedures and timelines to affected users and the Data Protection Board of India (DPBI).
- [ ] **Minors / Children's Data (DPDP Section 9):** Confirm obligations if customers under 18 place QR/pre-arrival orders via WhatsApp/web (verifiable parental consent / no behavioral tracking/targeted marketing to minors).
- [ ] **Tax / GST Record Retention Conflict:** Confirm statutory invoice retention period (Indian GST/Income Tax rules) vs DPDP erasure rights (validates anonymization approach above).
- [ ] **TRAI DLT & Meta WhatsApp Policies:** Confirm DLT registration for any SMS OTP/marketing and Meta template/opt-in rules for WhatsApp utility vs marketing messages.
- [ ] **Live Location Retention (Decision D-05):** Confirm policy for discarding transient foreground location coordinates immediately upon arrival/order completion.

---

## 7. Capture Steps Synced to `docs/PRODUCT_REQUIREMENTS.md`

These 10 capture requirements are reflected in `docs/PRODUCT_REQUIREMENTS.md` (Section 6 / Capture Requirements):

1. **Counter optional phone field** (non-blocking, skipped in 1 tap; tagged `unverified_counter`).
2. **Receipt QR token** linking a printed counter bill to a customer profile *if* the customer later scans it for digital updates or feedback.
3. **Order `table_session_id` / visit grouping fields** so multiple orders during one sitting are not double-counted as separate visits.
4. **Menu item `available_from` & availability toggle timestamps** so out-of-stock/new items are not falsely flagged as "unpopular."
5. **Cancellation reason taxonomy** (standardized enum: customer cancelled, staff rejected, out of stock, unpaid timeout, other).
6. **Promised ready timestamp (`promised_ready_at`) vs actual `ready_at`** to measure prep-time overruns objectively.
7. **<15-second Feedback entity** linked optionally to `order_id` (rating, positive/negative tag chips, optional single-line suggestion, verified-order flag, PII-scrubbed text).
8. **Granular Consent Log entity** (separate purposes: transactional WhatsApp, marketing opt-in, feedback follow-up, foreground live location session; notice version + timestamps + withdrawal).
9. **Owner action feedback** (`useful` / `dismissed` / `done`) on recommended action cards.
10. **Customer data erasure/anonymization workflow** preserving GST invoice aggregates while removing personal identifiers.

---

## 8. Open Questions (With Changeable Defaults)

1. **"Regular" threshold tuning** — *Default (changeable):* `>= 4` completed visits in the trailing 30 days, configurable per cafe (e.g., specialty/destination cafes may lower to `3`).
2. **Visit grouping rule** — *Settled:* **60-minute window** (or same dine-in table session) everywhere across .ZIP.
3. **Counter unverified phones** — *Default (changeable):* Count `unverified_counter` phone entries separately or flag low-confidence until WhatsApp verification; add outlier guard (e.g., warn manager if one phone appears on >5 unrelated bills in one day). **Needs founder confirmation.**
4. **Cross-order customer linking on table QR** — *Default (changeable):* Attribute all orders under a shared table QR session to the verified customer who placed them (acceptable for Stage 1 trial; multi-payer split attribution later).
5. **Receipt QR attribution window** — *Default (changeable):* Valid for **48 hours** after bill completion for retroactive linking and feedback.
6. **Feedback incentive** — *Default (changeable):* **No incentive** in Stage 1 to avoid biasing positive ratings; revisit in Stage 2 loyalty.
7. **Negative feedback alert routing** — *Default (changeable):* Flag `Not great` / `<= 2 star` feedback at the top of the owner/manager dashboard immediately; instant WhatsApp/push alert deferred until Stage 2.
8. **Minimum data gates** — *Default (changeable):* Proposed thresholds (`10`, `15`, `20`, `30`, `50`, `100` orders/customers) apply to start; review after the first 2 weeks of the One Bite trial.
9. **AI provider & data residency** — *Default (changeable):* No external LLM call in Stage 1; Stage 3 provider choice requires DPDP legal review. **Needs founder decision before Stage 3.**
10. **Deletion SLA & verification** — *Default (changeable):* Verify deletion requester via WhatsApp OTP/message from the registered number; complete anonymization within **15 days** (well under DPDP Rule 14's 90-day ceiling). **Needs legal/founder confirmation.**
11. **Customer-facing language** — *Default (changeable):* English first for One Bite trial; Hindi/regional language support for feedback and DPDP notices planned for Stage 2.
12. **Consent & WhatsApp manual offers (`HANDOFF.md` §6)** — *Aligned:* Owners send promotional offers manually via WhatsApp **only** to customers with `marketing_opt_in = true`; never export phone numbers to unauthorized staff.
