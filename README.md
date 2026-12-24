# .ZIP

A cafe management, ordering, and customer intelligence platform built for independent cafes in India (starting in Bhopal; first demo cafe: **One Bite**).

.ZIP aims for full feature parity with established POS platforms like Petpooja (staged over time; nothing dropped) while differentiating through:

1. **Easy-to-use cafe management & POS** designed for busy, non-technical owners and baristas.
2. **Pre-arrival ordering** built around a 5-minute arrival window so drinks are ready fresh as customers walk in — no app download required.
3. **Customer intelligence** that turns ordering and feedback data into clear, evidence-backed insights for cafe owners.

---

## Current Status

- **Phase:** Architecture & planning (**documentation only**).
- **Implemented:** Nothing yet — no backend code, frontend code, packages, or database schema scaffold exist.
- **Next step:** Complete the remaining architecture docs (`API_SPECIFICATION.md`, `SECURITY.md`, `DEVELOPMENT_ROADMAP.md`) and get founder approval before starting the first backend milestone.
- **Development rule:** Build the backend engine first. Plain test screens come right after ordering, pre-arrival, and kitchen backend work (`docs/HANDOFF.md` §15.7). Full frontend, branding, and polish come last.

---

## Planned Technical Stack (`docs/HANDOFF.md` §8)

- **Backend:** Node.js 22+, TypeScript, **Fastify**, PostgreSQL, Prisma ORM, REST APIs, Zod validation, secure session-based authentication, Vitest + API integration tests.
- **Future frontend:** Next.js, TypeScript, responsive web (no customer app download; customers use mobile web, table QR codes, and WhatsApp).
- **Architecture:** Multi-cafe SaaS data isolation from day one (no single-cafe hardcoding around One Bite).

*(Choices are evaluated before implementation; no package is added without a clear reason.)*

---

## Documentation Index

### Active Documents
| File | Purpose |
|---|---|
| [docs/HANDOFF.md](docs/HANDOFF.md) | Source of truth: project context, business rules (§6), technical direction (§8), rules for AI agents (§13), and founder-approved decisions (§15). |
| [docs/PRODUCT_REQUIREMENTS.md](docs/PRODUCT_REQUIREMENTS.md) | Roles & permissions, step-by-step order workflows, separate order/payment statuses & transitions, `BR-01`..`BR-20` business rules, capture steps, proposed scope split, conflicts, and open questions. |
| [docs/SYSTEM_ARCHITECTURE.md](docs/SYSTEM_ARCHITECTURE.md) | Modular monolith design, module dependencies, multi-cafe isolation, auth & offline PIN unlock, state handling, pre-arrival scheduling, live kitchen updates, swappable printing adapters (Windows/Android × USB/LAN/BT), offline invoice numbering & safety, mock WhatsApp adapter, hosting, and failure handling. |
| [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) | Stage 1 PostgreSQL schema: tables, columns, integer paise money, composite `cafe_id` tenant FKs, enums, ER diagram, sale-time snapshots, devices & printers, invoice series, offline sync, consent, audit log, erasure, and `BR-01`–`BR-22` enforcement map. |
| [docs/FEATURE_PARITY.md](docs/FEATURE_PARITY.md) | Petpooja feature-parity matrix with official source URLs, verification status, proposed build stages, external dependencies, and unverified items. |
| [docs/CUSTOMER_INSIGHTS.md](docs/CUSTOMER_INSIGHTS.md) | Customer intelligence dashboard metrics, mutually exclusive segments (`Regular → New → Returning`), 60-minute visit grouping, fast capture flows, evidence taxonomy, and DPDP Act checks. |

### Planned Architecture Documents (Not Yet Created)
- `docs/API_SPECIFICATION.md`
- `docs/SECURITY.md`
- `docs/DEVELOPMENT_ROADMAP.md`
