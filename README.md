# .ZIP

A cafe management, ordering, and customer intelligence platform built for independent cafes in India (starting in Bhopal; first demo cafe: **One Bite**).

.ZIP aims for full feature parity with established POS platforms like Petpooja (staged over time; nothing dropped) while differentiating through:

1. **Easy-to-use cafe management & POS** designed for busy, non-technical owners and baristas.
2. **Pre-arrival ordering** built around a 5-minute arrival window so drinks are ready fresh as customers walk in — no app download required.
3. **Customer intelligence** that turns ordering and feedback data into clear, evidence-backed insights for cafe owners.

---

## Current Status

- **Phase:** Milestone **M0 (Foundation)** scaffolded; feature modules (M1+) **not implemented yet**.
- **Implemented:** Fastify app skeleton with `/health/live` & `/health/ready`, Zod env validation, Pino logger with PII redaction, Prisma Stage 1 schema + PostgreSQL migration (composite FKs, `CHECK` constraints, partial unique indexes), and Vitest M0 test suite.
- **Next step:** Install/start local PostgreSQL (if not yet running), apply the migration to `zip_dev` and `zip_test`, verify all M0 DB acceptance tests pass, then approve Milestone M1.
- **Development rule:** Build the backend engine first. Plain test screens come right after ordering, pre-arrival, and kitchen backend work (`docs/HANDOFF.md` §15.7). Full frontend, branding, and polish come last.

---

## Local Setup & Test Commands (Milestone M0)

### Prerequisites
- **Node.js 22+** (tested on v24) and **npm 10+**
- **PostgreSQL 16+** running locally on port `5432` with two databases:
  - `zip_dev` (development)
  - `zip_test` (automated Vitest integration tests — kept strictly separate!)

On Windows, install PostgreSQL 16+ via `winget` (or the official PostgreSQL installer):
```powershell
winget install PostgreSQL.PostgreSQL.16
```
Then create the two databases using `psql`:
```sql
CREATE DATABASE zip_dev;
CREATE DATABASE zip_test;
```

### Setup & Run
```powershell
# 1. Install locked dependencies
npm install

# 2. Copy env template and fill in your local PostgreSQL password (never commit .env!)
Copy-Item .env.example .env

# 3. Generate Prisma client
npm run prisma:generate

# 4. Apply initial migration to zip_dev
npm run prisma:migrate:deploy

# 5. Apply initial migration to zip_test
$env:DATABASE_URL="postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/zip_test?schema=public"
npm run prisma:migrate:deploy

# 5b. Create/update the least-privilege runtime DB role (safe on empty DB, repeatable after migrations)
psql -v ON_ERROR_STOP=1 -v app_password="YOUR_STRONG_APP_PASSWORD" -d "postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/zip_dev" -f prisma/sql/setup_app_role.sql
psql -v ON_ERROR_STOP=1 -v app_password="YOUR_STRONG_APP_PASSWORD" -d "postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/zip_test" -f prisma/sql/setup_app_role.sql

# 6. Typecheck, build, and run ALL tests
npm run typecheck
npm run build
npm test
```

Start the dev server:
```powershell
npm run dev
```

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
| [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) | Stage 1 PostgreSQL schema: tables, columns, integer paise money, composite `cafe_id` tenant FKs, enums, ER diagram, 16-char invoice series, UPI settings, split payments, day-end closing, devices & printers, offline sync, consent, audit log, full phone erasure map, and `BR-01`–`BR-22` enforcement map. |
| [docs/API_SPECIFICATION.md](docs/API_SPECIFICATION.md) | Stage 1 REST API: conventions, auth/cookies, error codes, idempotency, endpoints, role requirements, and representative request/response shapes. |
| [docs/SECURITY.md](docs/SECURITY.md) | Stage 1 security baseline: auth/sessions, offline PIN security, RBAC (incl. Owner-only UPI), multi-cafe isolation, XSS/injection protection, full phone-number storage & erasure inventory, threat model, and DPDP checks. |
| [docs/DEVELOPMENT_ROADMAP.md](docs/DEVELOPMENT_ROADMAP.md) | Stage 1 milestones in dependency order (plain test screens right after ordering/pre-arrival/kitchen backend) with concrete runnable acceptance tests, plus Stage 2–4 horizon. |
| [docs/FEATURE_PARITY.md](docs/FEATURE_PARITY.md) | Petpooja feature-parity matrix with official source URLs, verification status, proposed build stages, external dependencies, and unverified items. |
| [docs/CUSTOMER_INSIGHTS.md](docs/CUSTOMER_INSIGHTS.md) | Customer intelligence dashboard metrics, mutually exclusive segments (`Regular → New → Returning`), 60-minute visit grouping, fast capture flows, evidence taxonomy, and DPDP Act checks. |

*All Stage 1 architecture documents are now drafted for founder review.*
