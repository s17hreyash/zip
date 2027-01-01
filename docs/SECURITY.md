# .ZIP — Security & Privacy Design (Stage 1)

> **Status:** Planning baseline (**documentation only — no code implemented yet**).
> **Product rule:** `.ZIP` isolates every independent cafe's data and protects customer personal information under India's **DPDP Act, 2023** & **DPDP Rules (Nov 13, 2025)**. *(Not legal advice — legal review required before public launch.)*
> **Companion docs:** [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md) · [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md) · [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) · [API_SPECIFICATION.md](API_SPECIFICATION.md)

---

## 1. Authentication & Session Security

1. **Staff accounts (online — NO default passwords):**
   - **Initial setup CLI:** Creating a cafe and its first `OWNER` uses an explicit server CLI (`setup:cafe`) that prompts for password with hidden input (or reads secure stdin) — **never hardcoded/default passwords, never passed in CLI argv/shell history**.
   - **Owner-controlled staff reset (single-cafe users ONLY):** `OWNER` calls `POST /staff/members/:userId/password-reset-token` to generate a one-time 256-bit token (stored **SHA-256 hashed** in `password_reset_tokens`, 30-min TTL). **Cross-cafe safety guard:** because `users.password_hash` is shared across cafes, an Owner **cannot** reset the password of a user who also holds an active membership in another cafe (`403 MULTI_CAFE_USER_RESET_FORBIDDEN`, logged to `audit_logs`). Those users must reset via operator recovery (or future verified self-service reset via email/WhatsApp). Consuming a valid token resets the password, revokes all active staff sessions, increments `pin_version`, and logs `audit_logs`.
   - **Locked-out Owner recovery:** Out-of-band operator procedure only — requires host/DB shell access + founder identity verification to run `recover:owner -- --email <owner>` (issues one-time hashed reset token, revokes active sessions, logs `audit_logs`). **Never** expose an unauthenticated web "magic reset" backdoor.
   - Passwords hashed with **Argon2id** (unique salt, memory-hard parameters tuned at implementation). Never store plaintext or reversible passwords.
   - Sessions use **256-bit cryptographically random opaque tokens** stored **SHA-256 hashed** in `staff_sessions`.
   - Delivered via `__Host-zip_staff` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`). **Never stored in `localStorage`.**
   - Instant server-side revocation on logout, password change, role change, or deactivation.
2. **Offline staff PIN unlock (registered devices only — 6 digits):**
   - Requires prior online registration & Owner/Manager sign-in. **An offline PIN MUST NEVER grant online access** (online routes accept only a password-authenticated `__Host-zip_staff` session cookie).
   - Server stores `offline_pin_hash` (Argon2id) + `pin_version` + salted **PBKDF2-SHA256** offline verifier; device IndexedDB stores **only** the minimal PBKDF2 verifier + `permissions_snapshot` + `offline_auth_expires_at` (default 72h, idle lock 15 min). **Zero plaintext PINs, passwords, session tokens, or customer phone numbers stored locally.**
   - Escalating lockout: `5` fails → `5m`, `10` fails → `15m`, `15` fails → **locked until online Manager/Owner reset**.
   - Backward clock jump >5 min forces online login before further offline unlocks.
   - **Honest limitation:** Browser-side lockouts cannot stop someone with direct access to browser dev tools or IndexedDB files from clearing lockout counters or attacking the local verifier offline. Physical device security, prompt device revocation, and PIN rotation remain essential.
   - Reconnect calls `sync-auth` first: revoked users/bumped `pin_version`s are purged immediately; bills legitimately issued before revocation are flagged `created_by_revoked_staff = true` for Owner audit.
   - Offline discounts require an **Owner or Manager PIN**; offline payments support Cash, UPI (with `"money arrived"` tick), and Card (with approval tick).
3. **Customer authentication (zero-login browse + WhatsApp OTP):**
   - Public menu browsing requires **no auth** and returns **zero PII**.
   - Self-service checkout requires WhatsApp OTP verification → separate `__Host-zip_customer` cookie scoped strictly to `(cafe_id, customer_id)`.
   - OTPs are **6-digit cryptographically random codes**, stored **only hashed** in `whatsapp_otp_challenges` (5-min TTL, max 5 attempts, one-time use).
   - **Hard rule: NEVER store raw OTPs in `notification_outbox`, `audit_logs`, or application logs.**
4. **CSRF protection:** `SameSite=Lax` + strict `Origin`/`Referer` verification on all state-changing routes (add double-submit CSRF token if frontend deploys on a different subdomain).
5. **Rate limiting:** Strict per-IP and per-phone throttling on login, OTP request/verify, order placement, feedback submission, and public QR endpoints (returns HTTP `429`).

---

## 2. Authorization & Role-Based Access Control (RBAC)

Check permissions **explicitly on every route handler** — never rely on hiding UI buttons.

| Sensitive Action | `Customer` | `Barista / Staff` | `Manager` | `Owner` |
|---|---|---|---|---|
| Browse public menu | Allow | Allow | Allow | Allow |
| View own orders only (BR-10) | Allow | — | — | — |
| Cancel order before `PREPARING` (BR-07) | Allow (own) | — | Allow | Allow |
| Cancel `PREPARING` / `READY` / `OUT_FOR_DELIVERY` (D-10) | **Deny** | **Deny** | Allow *(reason + audit)* | Allow *(reason + audit)* |
| Accept/reject `PENDING_ACCEPTANCE` | **Deny** | If granted | Allow | Allow |
| Verify Cash/UPI payment (`PAID` / `FAILED`) | **Deny** | Allow | Allow | Allow |
| **Waive** unpaid no-show (`WAIVED`) | **Deny** | **Deny** | Allow *(reason + audit)* | Allow *(reason + audit)* |
| Record manual **refund** | **Deny** | **Deny** | Allow *(reason + audit)* | Allow *(reason + audit)* |
| Apply **discount** | **Deny** | Up to `max_staff_discount_bps` *(default 0%)* | Up to Manager caps *(15% / ₹500 default)* | Unrestricted *(<= subtotal)* |
| Reset staff password (token) | **Deny** | **Deny** | **Deny** | **Allow ONLY** *(audit)* |
| Acknowledge offline price mismatch | **Deny** | **Deny** | Allow *(audit)* | Allow *(audit)* |
| **Day-end close** (incl. override reason) | **Deny** | **Deny** | Allow *(audit)* | Allow *(audit)* |
| View customer **phone numbers** (BR-11) | Own only | **Deny** *(default)* | Allow *(ops only)* | Allow |
| Export **consented marketing list** (BR-13) | **Deny** | **Deny** | **Deny** | Allow *(opted-in only)* |
| Change **UPI ID / payee name** | **Deny** | **Deny** | **Deny** | **Allow ONLY** *(audit log!)* |
| Manage staff roles / revoke devices | **Deny** | **Deny** | Non-owner devices *(if granted)* | Allow *(audit)* |
| View immutable `audit_logs` | **Deny** | **Deny** | **Deny** | Allow *(read-only)* |

---

## 3. Multi-Cafe Data Isolation

1. **Server-derived tenant ID:** `cafe_id` is pulled strictly from `staff_sessions.active_cafe_id` (after verifying active `cafe_memberships`), `customer_sessions.cafe_id`, or URL slug / signed QR token. **Never trust client-supplied `cafe_id`.**
2. **Database-level backstop:** Every tenant table has `cafe_id`, and all tenant-to-tenant foreign keys are **composite `(cafe_id, target_id)`** — PostgreSQL physically rejects cross-cafe references even if code has a bug.
3. **404 over 403 on ID probing:** When a user requests a resource ID belonging to another cafe, return `404 NOT_FOUND` so attackers cannot enumerate other cafes' order/customer IDs.
4. **Automated tests:** CI/Vitest runs a dedicated cross-cafe isolation test suite against every endpoint before shipping.

---

## 4. Input Validation, Money Safety & Output Escaping

1. **Strict Zod validation:** Every request body, query, param, and env var validated with Zod (`.strict()` rejects unknown fields such as spoofed `price`, `totalPaise`, `cafeId`, `role`, or `paymentStatus`).
2. **Server-side pricing (BR-09):** Online order totals, discounts, delivery fees, and taxes are **always** computed on the server from authoritative DB rows in **integer paise** (`INR × 100`).
3. **XSS protection (BR-12):** All customer-entered text (`customerNote`, `itemNote`, `deliveryAddress`, `deliveryLandmark`, `suggestionText`) is length-capped in Zod + DB `CHECK`, and **strictly escaped on display** (never `dangerouslySetInnerHTML`, never raw HTML in printed receipts or WhatsApp templates).
4. **SQL injection:** Use Prisma parameterized queries everywhere. Any raw SQL (e.g., `FOR UPDATE SKIP LOCKED` or atomic updates) must use tagged parameterized queries — **zero string interpolation**.
5. **Security headers:** HTTPS/HSTS everywhere, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY` (or strict CSP `frame-ancestors 'none'`).

---

## 5. Sensitive Data Handling & Full Phone-Number Storage Inventory

### 5.1 Zero Secrets & Log Redaction
- Secrets (`DATABASE_URL`, session/cookie secrets, WhatsApp API keys, future hosting keys) live **only in environment variables / secret manager** — never committed to git (`.gitignore` blocks `.env*`).
- **Pino log redaction** strips `phone`, `phoneNormalized`, `recipientPhone`, `otp`, `pin`, `password`, `authorization`, `cookie`, `trackingToken`, and `upiReference` from structured logs before writing stdout.

### 5.2 Complete Phone-Number Storage Inventory (DPDP Erasure Map)
When a `data_erasure_requests` record is verified and completed, **every single location below** must be scrubbed/deleted in **one transaction**:

| Table / Location | Column(s) | Action on Erasure |
|---|---|---|
| `customers` | `phone_normalized`, `display_name`, `phone_verification_status`, `erased_at` | Set `phone_normalized = NULL`, `display_name = NULL`, `phone_verification_status = 'ANONYMIZED'`, `erased_at = now()` |
| `customer_sessions` | `revoked_at` | Revoke all active sessions for `(cafe_id, customer_id)` |
| **`whatsapp_otp_challenges`** | `phone_normalized`, `otp_hash` | **Hard-delete all rows** matching `(cafe_id, phone_normalized)` (or scrub expired rows continuously on a daily cron!) |
| **`notification_outbox`** | `recipient_phone`, `payload_json` | Set `recipient_phone = NULL` and scrub any phone/address keys in `payload_json` for matching recipient (plus routine TTL scrub after delivery!) |
| `orders` | `delivery_address`, `delivery_landmark`, `customer_note` | Nullify `delivery_address`/`delivery_landmark`; run phone/email redaction on `customer_note` *(financial totals & `invoices` stay intact for GST!)* |
| `feedback` | `suggestion_text` | Run phone/email redaction regex before storing AND on erasure; keep `rating` & `tags` aggregates |
| `consent_logs` | *(no phone stored)* | References anonymized `customer_id` only; append withdrawal row `granted = false` |
| `audit_logs` | `metadata_json` | **Policy:** Never write customer phone numbers into `audit_logs` in the first place |
| **Application logs** | — | Redacted by Pino before emission |
| **PostgreSQL backups** | — | Document backup rotation/expiry window (confirm exact period with Indian legal counsel under DPDP Rules) |

> **Remember:** `pre_arrival_details.approx_distance_meters` and `last_location_ping_at` are **cleared automatically** when an order reaches `READY`, `COMPLETED`, `CANCELLED`, or `EXPIRED` — zero persistent GPS history is ever stored.

### 5.3 Webhook & External Integration Security
- Verify **HMAC-SHA256 signature** on every incoming WhatsApp provider webhook before processing.
- Reject replayed provider webhooks using `provider_message_id` idempotency.

---

## 6. Stage 1 Threat Model (Independent Cafes)

| Threat | Mitigation |
|---|---|
| **Fake table QR spam orders** | Suspicious order threshold (BR-04) routes to `PENDING_ACCEPTANCE`; staff can regenerate QR token immediately if leaked. |
| **Staff diverting UPI payments** | **Only `OWNER`** can modify `upi_id` / `upi_payee_name`, with mandatory immutable `audit_logs` diff. |
| **Fake UPI payment screenshot** | No auto-paid from customer claim (`PENDING_VERIFICATION` only); staff verify directly in cafe bank/UPI app/soundbox (BR-02). |
| **Customer skipping unpaid no-show bill** | BR-06 blocks new advance orders when `UNPAID`/`PARTIALLY_PAID`/`FAILED` balance exists on terminal/owed orders until settled or Manager-waived. |
| **Cross-cafe data leak** | Server-derived `cafe_id` + composite FKs `(cafe_id, id)` + Vitest cross-tenant test suite. |
| **Offline clock tampering to extend PIN window** | Backward clock jump >5 min forces online re-auth before offline unlock. |
| **Lost/cleared offline browser bills** | `navigator.storage.persist()` + unsynced count badge + logout/tab-close warnings + quarantine-before-wipe on device revocation. |
| **Bad Wi-Fi duplicate billing** | `Idempotency-Key` header + `UNIQUE (cafe_id, idempotency_key)` + per-device invoice series uniqueness. |
| **Stored XSS via order note / feedback** | Zod caps + strict output escaping (BR-12) + no raw HTML rendering. |
