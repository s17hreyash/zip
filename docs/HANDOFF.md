# .ZIP: Project Context and Development Handoff

**Company:** .ZIP
**Demo cafe:** One Bite
**Market:** India, initially Bhopal
**Team:** Two-person startup
**Stage:** Fresh development workspace in Google Antigravity

## 1. What is .ZIP?

A cafe management, ordering and business intelligence platform for independent cafes in India. The ambition is a comprehensive platform that competes directly with Petpooja and similar POS platforms, without simply replicating them.

Differentiation:
1. Easy-to-use cafe management and POS.
2. Pre-arrival ordering and a better customer experience.
3. Customer intelligence and business insights.

**Vision:** a complete operating system for independent cafes that makes management easier and helps owners understand customers and decide better. The buyer is a busy, non-technical cafe owner, so simplicity and usability are fundamental.

## 2. User groups

### Customers
No app download. They use a mobile web app, table QR codes and WhatsApp. They can browse menus, customise products, place takeaway, table and pre-arrival orders, select an arrival window, track status, view history and give feedback. WhatsApp is used for communication, notifications and possibly ordering (WhatsApp Business Platform may be required).

### Employees and baristas
Tablet or browser. View incoming orders, accept suspicious or unverified orders, see scheduled orders, know when to start preparing, update status, mark ready, manage counter orders, handle payments. The kitchen interface must be extremely simple.

### Owners and managers
Dashboard for cafe information, staff, menu, pricing, inventory, orders, tables, billing, payments, discounts, customer records, settings, sales reports, customer analytics and business intelligence. The biggest differentiation appears here.

## 3. Main differentiator: pre-arrival ordering

A regular about 10 minutes away orders their usual coffee and says when they expect to arrive. The kitchen receives it under **Not yet** and preparation is scheduled so the drink is ready around arrival. Goals: less waiting, shorter queues, better experience, fresh products, repeat orders.

Established decisions:
- Repeat orders happen before arrival.
- Arrival is a five-minute window, not an exact minute.
- Kitchen preparation is scheduled around expected arrival.
- The kitchen's primary action is a one-tap Ready.
- Target customers are generally within a 10-minute walk.
- Walking estimates are more useful than traffic-based predictions for this use case.

## 4. Customer intelligence

Traditional POS shows what sold and revenue. .ZIP should also explain customer behaviour and show opportunities: the equivalent of a UX research and business intelligence dashboard, with clear infographics, charts and actionable insights.

- **Segmentation:** new, returning and regular customers, retention, visit frequency.
- **Ordering behaviour:** most and least ordered products, combinations, peak periods, patterns.
- **Preferences:** popular products, preferences, customisations, requested additions.
- **Feedback:** likes, criticisms, common complaints, positive feedback, repeated suggestions, trends.
- **Business intelligence:** revenue trends, sales and product performance, retention trends, menu opportunities, promotions, improvement suggestions.

**Requirement:** recommendations must be supported by actual data. Low sales do not automatically mean customers dislike a product. The system must distinguish observed facts, customer feedback, statistical patterns and AI recommendations. AI helps interpret data and never fabricates opinions or results. The dashboard must be understandable to non-technical owners.

## 5. Product modules

Authentication; user management; cafe management; menu management; order management; pre-arrival ordering; POS; kitchen management; table management; inventory; customer management; payments; billing; CRM; analytics; customer intelligence; business intelligence; WhatsApp integration.

These are planned capabilities, not all to be built immediately.

## 6. Business and operational rules

- Customers pay using the cafe's own UPI QR or cash.
- Staff verify UPI payments and mark orders paid.
- Automatic payment confirmation is not currently implemented.
- Suspicious table orders wait for staff acceptance rather than being automatically blocked.
- First-time customer orders and all delivery orders require staff acceptance.
- Customers with unsettled unpaid orders cannot place new advance orders until settlement.
- Customers can cancel only before preparation begins.
- Duplicate requests caused by bad Wi-Fi must not create duplicate orders.
- Prices must always be calculated and validated on the server.
- Customers can see only their own orders.
- Customer phone numbers are accessible only to authorised staff.
- Customer-entered text must be escaped before display.
- Offers are initially sent manually by the owner through WhatsApp, only to customers who have consented.

## 7. Development approach

Backend and functional system first; frontend, branding and visual design later.

1. **Architecture:** requirements, roles, workflows, system architecture, database schema, API contracts, permissions, security, module dependencies.
2. **Backend, module by module:** foundation; database; authentication and authorisation; cafe management; menu; orders; pre-arrival scheduling; kitchen; POS and billing; payments; customers; inventory; CRM and WhatsApp; analytics; intelligence and recommendations. Validate this order against dependencies.
3. **Backend testing:** APIs, database integrity, authentication, role permissions, cafe data isolation, concurrent orders, duplicate prevention, payment reconciliation, business rules, security.
4. **Functional frontend:** customer, kitchen and owner interfaces; usable, simple, responsive.
5. **Advanced UX and branding:** logo, identity, graphics, illustrations, animations, micro-interactions, advanced infographics, polish.
6. **Deployment and real-world testing:** hosting, HTTPS, real Android, iPhone and UPI testing, real workflows, customer feedback, cafe trial.

## 8. Technical stack (preferred)

Backend: Node.js 22+, TypeScript, PostgreSQL, Prisma, REST, Zod, secure session-based authentication, Vitest and API integration tests. Future frontend: Next.js, TypeScript, responsive web. No frontend implementation during the initial backend architecture phase. Evaluate choices before implementation and add no package without a clear reason.

## 9. Multi-cafe SaaS architecture

One Bite is the first demo, but the platform serves many independent cafes. Support multi-cafe from the start: isolated business data, records associated with a cafe, users access only authorised cafes, scoped roles, extensible relationships. Do not build around One Bite as a permanent single cafe. Onboarding and SaaS administration can come later. No premature enterprise infrastructure.

## 10. UX and design philosophy

Practical, clean, modern and very easy to use, for a busy owner, a barista in a rush and a customer ordering while walking.

Principles: simple navigation, clear hierarchy, minimal cognitive load, large tap targets, understandable labels, predictable interactions, fast workflows, responsive layouts, no unnecessary screens, no harmful decoration. Good UX does not mean minimal functionality. Functional interfaces first; polish last.

## 11. Brand identity (future reference)

Name **.ZIP**, always uppercase including the dot. Concept: "A coffee ring compressed into data." A loose, wavy, handmade ring becomes straight, evenly spaced lines: mess becoming order.

Colours: warm white #FDF6E4, dark coffee brown #3A241B, brick red #A63A22. Brick red is only for the square dot, once per layout.

Type and visuals: heavy geometric sans-serif wordmark, solid square dot, spacious layouts, at least 50% negative space, tech meets art, handcrafted but precise.

Avoid: gradients, glows, circuit graphics, 3D, zipper illustrations, folder icons, coffee cup or bean icons, mascots, blue, stock photography, invented taglines or contact information.

## 12. Environment and workflow

Antigravity, in a new folder named `.zip`, initially empty. An older prototype archive contained `1-app` (Node.js and SQLite, 26 passing tests), `2-demo`, `3-new-design`, `4-artwork` and `5-video`. It is reference only. Do not assume those files exist; inspect before reusing.

Workflow: AI agent explains the task and writes the prompt; founder runs it in Antigravity; Antigravity reports; founder shares the report; agent reviews; testing and verification; next task approved. Use small milestones, never "build the whole app".

## 13. Rules for the AI agent

Act as senior startup CTO, software architect and product designer.

1. Do not assume files exist without inspecting them.
2. Do not invent completed functionality.
3. Do not add features nobody requested.
4. Do not change established decisions without explaining the problem.
5. Do not overengineer.
6. Explain trade-offs in understandable language.
7. Preserve business rules.
8. Validate every important implementation.
9. Distinguish implemented, tested and untested.
10. Never expose API keys, credentials, PINs, customer phone numbers or database files.
11. Do not sacrifice usability for technical complexity.
12. One milestone at a time.
13. Wait for approval before major implementation stages.

## 14. Current status

*(Historical baseline — see §16 for current status as of 2026-12-31.)*
No backend implementation is approved yet. The current task is to establish product and backend architecture before writing code. Deliverables: README.md and, in docs/, PRODUCT_REQUIREMENTS.md, SYSTEM_ARCHITECTURE.md, DATABASE_SCHEMA.md, API_SPECIFICATION.md, SECURITY.md, DEVELOPMENT_ROADMAP.md. The founder approves these before the first backend milestone.

**Guiding principle: Build the engine first. Make it beautiful afterwards.**

## 15. Founder-approved decisions added on 2026-12-25

Where these differ from earlier sections, these apply.

1. Delivery orders are in scope and require staff acceptance.
2. Full feature parity with Petpooja, plus pre-arrival ordering and customer intelligence. Build is staged; nothing is dropped.
3. Customers browse without login and verify through WhatsApp when ordering.
4. Pay at pickup is a per-cafe setting. Existing acceptance and unpaid-order rules apply.
5. Arrival is a five-minute window. Live location is optional and only while the page is open. "I've arrived" button. No reliance on background GPS.
6. Counter billing and kitchen ticket printing work offline on the billing device and sync without duplicates. Offline bills use the last synced menu and price version; the server checks on sync and flags mismatches. Online ordering pauses while the cafe is offline.
7. Plain test screens are built after ordering, pre-arrival and kitchen backend work.

## 16. Founder-approved decisions added on 2026-12-31

Where these differ from earlier sections (including §14 and §15), these apply.

### Complete Cafe Solution Scope
`.ZIP` is a **complete cafe solution**. Keep **everything already planned** — including full Petpooja parity, pre-arrival ordering, direct & staged aggregator delivery, **WhatsApp `"Hi"` menu link** and **table QR** ordering, offline billing, printing, and the **Customer Insights dashboard**. Nothing is removed or downgraded.

### Additional Required Capabilities
1. **Owner dashboard:** today's sales, expenses, profit, hourly sales, and top items.
2. **Waiter phone ordering** that goes straight to the kitchen screen.
3. **Card payments** alongside Cash and UPI *(manual recording first; automatic EDC/gateway integration remains Stage 2)*, with **day-end closing split by method** (`Cash`, `UPI`, `Card`).
4. **Live stock** with low-stock warnings.
5. **Expenses** with categories.
6. **Vendor bills**, showing **paid** and **pending** amounts.
7. **Staff attendance, shifts, and salary.**
8. **Monthly report:** best sellers, where money went, and profit.
9. **Separate logins for Owner, Manager, Cashier, and Kitchen** — while keeping existing `OWNER`, `MANAGER`, and `BARISTA_STAFF` roles working.

### Proposed Build Sequence (2026-12-31)
- **Already implemented in code (as of commit `add90c6`):** M0–M7.6 + manual-testing fixes (`DINE_IN` channel, physical-only staff devices, auth/RBAC/audit, cafes/UPI/hours/tables/devices/printers/menu versioning, mock WhatsApp OTP & consent, orders/60s ACK/state machine, pre-arrival & kitchen SSE, Cash/UPI payments/splits/discounts/waive/refunds/16-char invoices/day-end close, browser print 58mm/80mm, local POS test screens, pre-bill item void/reduce, incremental KOTs & duplicate reprint, move bill).
- **Phase (a):** Card payment (`CARD`) + day-end split by method, Owner dashboard, and monthly sales/profit report *(expenses/profit complete once Phase (b) lands)*.
- **Phase (b):** Expenses with categories and vendor bills (paid & pending).
- **Phase (c):** Offline billing, PIN unlock & sync (M8), swappable ESC/POS printing & hardware certification (M9), GST accountant confirmation (`OQ-06`), hosting & backups, and real WhatsApp BSP integration including the **`"Hi"` menu link** flow (M11).
- **Phase (d):** Live stock with low-stock warnings, staff attendance/shifts/salary, and additive separate logins for **Cashier** and **Kitchen** (keeping existing roles working).
- **Then the rest of the plan:** Feedback (<15s) & DPDP erasure sweep (M10), waiter phone ordering, full Customer Insights infographic dashboard, and all remaining Stage 2–4 Petpooja parity modules.

### Conflicts Flagged Against Earlier Sections
- §14 still says *"No backend implementation is approved yet"* — **superseded** by implemented milestones M0–M7.6 (`add90c6`).
- Card payment (`CARD`) moves ahead of Stage 2 payment-gateway work (manual recording in Phase (a); auto EDC/gateway remains Stage 2).
- `DINE_IN` channel is implemented in code (`0008_add_dine_in_channel`) for staff-created table orders; `TABLE_QR` is strictly for customer QR orders.
- Current local dev test screens use a temporary teal/grey POS palette for readability; §11 brand colours (`#FDF6E4`, `#3A241B`, `#A63A22`) remain the future visual branding reference.