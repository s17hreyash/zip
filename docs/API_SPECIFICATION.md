# .ZIP — REST API Specification (Stage 1 Only)

> **Status:** Planning baseline (**documentation only — no code implemented yet**).
> **Framework:** **Fastify** (Node.js 22+, TypeScript, Zod validation, PostgreSQL + Prisma).
> **Base Path:** `/api/v1` (JSON over HTTPS; `application/json; charset=utf-8`).
> **Companion docs:** [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md) · [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md) · [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) · [SECURITY.md](SECURITY.md)

---

## 1. Global Conventions

- **Naming:** JSON fields use **`camelCase`**. Money fields end in **`Paise`** and are integers (`INR × 100`, e.g., `18000` = ₹180.00). **Never floats.**
- **Timestamps:** ISO-8601 UTC strings (`"2026-12-25T04:50:00.000Z"`). Local dates (`businessDate`) use `"YYYY-MM-DD"` in the cafe's timezone.
- **Authentication cookies (separate surfaces):**
  - Staff: `__Host-zip_staff` (`HttpOnly`, `Secure`, `SameSite=Lax`, opaque hashed token in `staff_sessions`).
  - Customer: `__Host-zip_customer` (`HttpOnly`, `Secure`, `SameSite=Lax`, opaque hashed token in `customer_sessions`, scoped to `(cafeId, customerId)`).
- **Tenant scoping:** Staff endpoints derive `cafeId` **strictly from the authenticated session's `active_cafe_id`** (never from request body/query). Public browsing resolves `cafeId` from `:cafeSlug` or signed table QR token.
- **Idempotency (BR-08):** All order-creating and offline-sync `POST` endpoints **require** header `Idempotency-Key: <uuid-v4>`. Repeating the same key returns HTTP `200` (with `replayed: true`) and the original resource instead of creating a duplicate.
- **Pagination:** Cursor or limit/offset (`?limit=50&cursor=<id>`, max `limit=100`).
- **Standard success response:** `{ "data": { ... }, "meta": { "requestId": "..." } }`
- **Standard error envelope:**
  ```json
  {
    "error": {
      "code": "UNSETTLED_UNPAID_ORDER",
      "message": "Please clear your previous unpaid order before placing a new advance order.",
      "details": { "orderId": "..." },
      "requestId": "req_01J..."
    }
  }
  ```

### Standard Error Codes
| HTTP | Code | Meaning |
|---|---|---|
| `400` | `VALIDATION_ERROR` | Zod schema validation failed (`details` lists fields). |
| `400` | `IDEMPOTENCY_KEY_REQUIRED` | Missing or invalid UUID `Idempotency-Key` header. |
| `401` | `UNAUTHENTICATED` | Missing, expired, or revoked session cookie/token. |
| `403` | `FORBIDDEN` | Authenticated user lacks required role/permission (e.g., Barista cancelling `READY` or Manager editing UPI ID). |
| `403` | `CAFE_ACCESS_DENIED` | Attempted access outside authorized `cafe_id`. |
| `404` | `NOT_FOUND` | Resource missing (or belongs to another cafe — avoid leaking cross-cafe existence!). |
| `409` | `INVALID_STATE_TRANSITION` | Order/payment state changed concurrently or transition disallowed (e.g., customer cancelling `PREPARING` order). |
| `409` | `UNSETTLED_UNPAID_ORDER` | BR-06 blocked advance order (`UNPAID`/`PARTIALLY_PAID`/`FAILED` owed balance). |
| `409` | `DAY_END_BLOCKED` | Unsynced bills or unacknowledged mismatches remain without override reason. |
| `409` | `OVERPAYMENT_NOT_ALLOWED` | Payment sum would exceed `orders.totalPaise`. |
| `422` | `CAFE_OFFLINE` | Cafe is currently offline (`OFFLINE` or manual pause) — online ordering paused (BR-19). |
| `422` | `ITEM_UNAVAILABLE` | Requested menu item/modifier is out of stock or archived. |
| `429` | `RATE_LIMITED` | Too many OTP, login, or API requests. |
| `503` | `WHATSAPP_UNAVAILABLE` | OTP/provider failure — direct customer to order at counter. |

---

## 2. Endpoint Groups (Stage 1)

### 2.1 Health
| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/health/live` | Public | Process liveness check |
| `GET` | `/health/ready` | Public | DB connectivity readiness check |

### 2.2 Staff Authentication & Offline Device Auth
| Method | Path | Auth / Role | Purpose |
|---|---|---|---|
| `POST` | `/auth/staff/login` | Public (rate-limited) | Email/phone + password login; sets `__Host-zip_staff` cookie |
| `POST` | `/auth/staff/logout` | Staff | Revokes current session; warns client if unsynced bills exist locally |
| `GET` | `/auth/staff/me` | Staff | Current user, role, permissions, authorized cafes |
| `POST` | `/auth/staff/switch-cafe` | Staff | Switches `active_cafe_id` (verifies active membership!) |
| `POST` | `/staff/me/offline-pin` | Staff | Set/reset own offline PIN (Argon2id hashed; increments `pin_version`) |
| `POST` | `/staff/memberships/:userId/reset-pin-lock` | `MANAGER` / `OWNER` | Clears `pin_locked_offline_until_reset` & logs audit event |
| `POST` | `/staff/members/:userId/password-reset-token` | **`OWNER` ONLY** | Issues one-time hashed reset token (30-min TTL) shown once to Owner (no default passwords!). **Returns `403 MULTI_CAFE_USER_RESET_FORBIDDEN` if user has active membership in another cafe.** |
| `POST` | `/auth/staff/password-reset/confirm` | Public (token-verified) | Consumes one-time reset token, sets new password (Argon2id), revokes sessions & bumps `pin_version` |
| `POST` | `/staff/devices/:deviceId/sync-auth` | Staff (device-bound) | Syncs authorized staff PIN verifiers, removes revoked users, returns `offlineAuthExpiresAt` |

### 2.3 Customer WhatsApp Verification (Public → Customer Session)
| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/public/:cafeSlug/auth/otp/request` | Public (rate-limited) | Sends WhatsApp OTP via adapter (**mock adapter** in Stage 1 dev; raw OTP **never** stored in outbox/DB!) |
| `POST` | `/public/:cafeSlug/auth/otp/verify` | Public (rate-limited) | Verifies OTP, creates/links customer, sets `__Host-zip_customer` cookie |
| `POST` | `/customer/logout` | Customer | Revokes customer session |
| `GET` | `/customer/me` | Customer | Customer profile (self only), active consent flags, blocking unpaid flag |
| `POST` | `/customer/consents` | Customer | Record/withdraw unbundled consent purpose (`MARKETING_OPT_IN`, etc.) |
| `POST` | `/customer/erasure-requests` | Customer | Submit DPDP data deletion request (verified via WhatsApp session) |

### 2.4 Cafe Settings, UPI, Hours, Tables, Devices & Printers
| Method | Path | Auth / Role | Purpose |
|---|---|---|---|
| `GET` | `/staff/cafe` | Staff | Cafe profile, settings, online/offline status |
| `PATCH` | `/staff/cafe/settings` | `OWNER` *(some ops fields `MANAGER`)* | Tax mode, pay-at-pickup, delivery toggle, timeouts, segment thresholds |
| `PATCH` | `/staff/cafe/upi` | **`OWNER` ONLY** | Update `upiId` & `upiPayeeName` (mandatory `audit_logs` entry!) |
| `PUT` | `/staff/cafe/hours` | `OWNER` / `MANAGER` | Replace weekly operating hours |
| `PATCH` | `/staff/cafe/online-override` | Staff *(granted)* / `MANAGER` / `OWNER` | Manual pause/resume of online ordering |
| `GET/POST` | `/staff/members` | `OWNER` *(GET also `MANAGER`)* | List/invite staff memberships |
| `PATCH` | `/staff/members/:id` | `OWNER` | Role/permissions/deactivate (instant session revoke + `pin_version` bump) |
| `GET/POST` | `/staff/tables` | `MANAGER` / `OWNER` *(GET all staff)* | List/create tables + opaque QR tokens |
| `POST` | `/staff/tables/:id/regenerate-qr` | `MANAGER` / `OWNER` | Invalidates old QR hash, issues new printable QR |
| `POST` | `/staff/tables/:tableId/close-session` | Staff | Manually clear/turn table (`STAFF_CLOSED`) |
| `GET/POST` | `/staff/devices` | `OWNER` / `MANAGER` *(GET all staff)* | Register billing/kitchen device (validates 2-char `deviceCode`, `^[A-Z0-9]{2}$`) |
| `POST` | `/staff/devices/:id/revoke` | `OWNER` / `MANAGER` | Marks device `REVOKED` (never reuse old `deviceCode`!) |
| `GET/POST/PATCH` | `/staff/printers` | `OWNER` / `MANAGER` | Configure per-device `PrinterAdapter` (`LAN_TCP`, `USB`, `BLUETOOTH`, `BROWSER_FALLBACK`) |

### 2.5 Menu & Versioning
| Method | Path | Auth / Role | Purpose |
|---|---|---|---|
| `GET` | `/public/:cafeSlug/menu` | Public **(no login)** | Published menu, prices, modifiers, live availability, `menuVersionId`, `onlineStatus`, `upiQr` config presence |
| `GET` | `/public/:cafeSlug/tables/:qrToken` | Public **(no login)** | Validates table QR token, returns table label + menu |
| `GET` | `/staff/menu/latest-snapshot` | Staff | Downloads latest published `menu_versions` snapshot for IndexedDB caching |
| `POST/PATCH` | `/staff/menu/categories` | `OWNER` / `MANAGER` | Manage categories |
| `POST/PATCH` | `/staff/menu/items` | `OWNER` / `MANAGER` | Manage items, prices (`*Paise`), GST bps, `prepTimeMin` |
| `PATCH` | `/staff/menu/items/:id/availability` | Staff *(granted)* / `MANAGER` / `OWNER` | Quick 86 / stock-out toggle (writes `menu_availability_logs`) |
| `POST/PATCH` | `/staff/menu/modifier-groups` | `OWNER` / `MANAGER` | Manage modifiers & options |
| `POST` | `/staff/menu/publish` | `OWNER` / `MANAGER` | Publishes new immutable `menu_versions` snapshot (`versionNumber + 1`) |

### 2.6 Public Self-Service Ordering, Tracking & Feedback
| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/public/:cafeSlug/orders` | Customer (`__Host-zip_customer`) + `Idempotency-Key` | Place `TAKEAWAY`, `TABLE_QR`, `PRE_ARRIVAL`, or `DELIVERY` order. Server computes prices/taxes; enters `PENDING_ACK` (60s ACK timer!) |
| `GET` | `/customer/orders` | Customer | List **own** orders only (BR-10) |
| `GET` | `/public/orders/:trackingToken` | Signed token *(or Customer)* | Live order & payment status (no PII/phone exposed!) |
| `GET` | `/public/orders/:trackingToken/stream` | Signed token *(or Customer)* | SSE live status updates |
| `POST` | `/public/orders/:trackingToken/cancel` | Customer *(own order)* | Cancels **only before `PREPARING`** (`PENDING_ACK`, `PENDING_ACCEPTANCE`, `NOT_YET`) |
| `POST` | `/public/orders/:trackingToken/arrived` | Customer *(own order)* | **`"I've arrived"`** button — promotes `NOT_YET` → `PREPARING` (**"Make now"**) |
| `POST` | `/public/orders/:trackingToken/approaching` | Customer *(own order)* | Foreground-only live location ping — sets **`isApproaching = true`** display badge (**does NOT alter `scheduledPrepAt`**) |
| `POST` | `/public/orders/:trackingToken/payment-claim` | Customer *(own order)* | Marks UPI transfer sent (`PENDING_VERIFICATION`) with optional `upiReference` |
| `POST` | `/public/feedback` | Order tracking token or receipt QR token | <15-second feedback submission (1 per order; PII scrubbed) |
| `POST` | `/public/receipts/:receiptQrToken/claim` | Customer | Retroactively links anonymous counter receipt (within 48h) to customer profile |

### 2.7 Staff Orders, Kitchen Queue & Device Heartbeat
| Method | Path | Auth / Role | Purpose |
|---|---|---|---|
| `POST` | `/staff/devices/:deviceId/heartbeat` | Staff (device-bound) | Every ~15s; reports `unsyncedBillCount`, `persistentStorageGranted`, `lastMenuVersionSynced`; keeps cafe `ONLINE` |
| `GET` | `/staff/kitchen/snapshot` | Staff | All active `PENDING_ACK`, `PENDING_ACCEPTANCE`, `NOT_YET`, `PREPARING` (**"Make now"**), `READY` orders |
| `GET` | `/staff/kitchen/stream` | Staff | **SSE stream** (`Last-Event-ID` catch-up via `order_status_events.id`) |
| `POST` | `/staff/orders` | Staff + `Idempotency-Key` | Online counter walk-in order (skips `PENDING_ACK`; enters `PREPARING` directly; optional phone) |
| `POST` | `/staff/orders/:id/ack` | Staff (device-bound) | **60s device ACK** — stamps `confirmedAt` & auto-routes `PENDING_ACK` → `PENDING_ACCEPTANCE` / `NOT_YET` / `PREPARING` |
| `POST` | `/staff/orders/:id/accept` | Staff *(granted)* / `MANAGER` / `OWNER` | `PENDING_ACCEPTANCE` → `NOT_YET` or `PREPARING` (**"Make now"**) |
| `POST` | `/staff/orders/:id/reject` | Staff *(granted)* / `MANAGER` / `OWNER` | `PENDING_ACCEPTANCE` → `REJECTED` (reason required) |
| `POST` | `/staff/orders/:id/ready` | Staff | Kitchen's **single routine tap**: `PREPARING` → `READY` |
| `POST` | `/staff/orders/:id/out-for-delivery` | Staff | `READY` → `OUT_FOR_DELIVERY` (delivery only) |
| `POST` | `/staff/orders/:id/complete` | Staff | `READY` / `OUT_FOR_DELIVERY` → `COMPLETED` |
| `POST` | `/staff/orders/:id/cancel` | **`MANAGER` / `OWNER`** *(for `PREPARING`/`READY`/`OUT_FOR_DELIVERY`)* | Mandatory reason + audit log |

### 2.8 Payments, Split Payments, Waive, Refunds & Day-End Close
| Method | Path | Auth / Role | Purpose |
|---|---|---|---|
| `POST` | `/staff/orders/:id/payments` | Staff + `Idempotency-Key` | Record Cash or UPI payment row for standalone order (supports **split payments**); recomputes `orders.payment_status` |
| `POST` | `/staff/orders/:id/discount` | Staff *(within cap)* / `MANAGER` / `OWNER` | Apply order-level `FLAT_PAISE`/`PERCENT_BPS` discount (mandatory `reason` + `audit_logs`) |
| `POST` | `/staff/table-sessions/:sessionId/bill` | Staff + `Idempotency-Key` | Issue **one consolidated invoice** covering all non-cancelled orders in a table session |
| `POST` | `/staff/table-sessions/:sessionId/discount` | Staff *(within cap)* / `MANAGER` / `OWNER` | Apply session-level discount (mandatory `reason` + `audit_logs`) |
| `POST` | `/staff/table-sessions/:sessionId/payments` | Staff + `Idempotency-Key` | Record Cash or UPI **split payment(s)** against the table session; mirrors status to all session orders |
| `POST` | `/staff/table-sessions/:sessionId/waive` | **`MANAGER` / `OWNER` ONLY** | Waive remaining unpaid/partial session balance (mandatory reason + audit log) |
| `GET` | `/staff/table-sessions/:sessionId/upi-qr` | Staff / Customer *(session)* | Returns `upi://pay` payload for remaining session balance |
| `POST` | `/staff/payments/:paymentId/verify` | Staff | Mark `PENDING_VERIFICATION` → `PAID` or `FAILED` (BR-02) |
| `POST` | `/staff/orders/:id/waive` | **`MANAGER` / `OWNER` ONLY** | Waive remaining unpaid/partial balance on no-show/unsettled order (mandatory reason + audit log) |
| `POST` | `/staff/payments/:paymentId/refunds` | **`MANAGER` / `OWNER` ONLY** | Record manual Cash/UPI refund + recompute `orders.payment_status` |
| `GET` | `/staff/orders/:id/upi-qr` | Staff / Customer *(own)* | Returns `upi://pay?pa=<upiId>&pn=<payee>&am=<remaining>&cu=INR` payload from cafe settings |
| `GET` | `/staff/day-end/:businessDate` | `MANAGER` / `OWNER` | Preview cash/UPI totals, unsynced bills, unacknowledged mismatches, open orders |
| `POST` | `/staff/day-end/:businessDate/close` | **`MANAGER` / `OWNER` ONLY** | Freeze reconciliation snapshot (`overrideReason` mandatory if unsynced bills or mismatches > 0) |

### 2.9 Offline Sync
| Method | Path | Auth / Role | Purpose |
|---|---|---|---|
| `POST` | `/staff/offline-sync/bills` | Staff (device-bound) + `Idempotency-Key` | Upload batch of offline bills; deduplicates; accepts unknown `menuVersionId` (`null`) with `UNKNOWN_MENU_VERSION` flag |
| `GET` | `/staff/offline-sync/mismatches` | `MANAGER` / `OWNER` | List unacknowledged `price_mismatch_flags` |
| `POST` | `/staff/offline-sync/mismatches/:id/acknowledge` | **`MANAGER` / `OWNER` ONLY** | Acknowledge mismatch with note + audit log |

### 2.10 Customers, Basic Stage 1 Reports & Audit
| Method | Path | Auth / Role | Purpose |
|---|---|---|---|
| `GET` | `/staff/customers` | `MANAGER` / `OWNER` *(phones hidden from unauthorized roles — BR-11)* | List customers, segment (`Regular`/`New`/`Returning`), unpaid flag |
| `GET` | `/staff/customers/consented-offers` | **`OWNER` ONLY** | Customers with active `MARKETING_OPT_IN = true` for manual WhatsApp offers (BR-13) |
| `GET` | `/staff/reports/summary` | `MANAGER` / `OWNER` | Sales, payment modes, peak hours, top items, unidentified order share, segments |
| `GET` | `/staff/audit-logs` | `OWNER` *(read-only)* | Filterable immutable audit log |

---

## 3. Key Request & Response Examples

### `POST /api/v1/public/:cafeSlug/orders`
*Headers:* `Idempotency-Key: 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d`
```json
{
  "channel": "PRE_ARRIVAL",
  "arrivalWindowStart": "2026-12-25T05:15:00.000Z",
  "liveLocationOptedIn": false,
  "items": [
    {
      "menuItemId": "0194...",
      "quantity": 1,
      "modifierOptionIds": ["0194..."],
      "itemNote": "Less ice"
    }
  ],
  "customerNote": "Will pick up at bar"
}
```
*Note:* **No price, tax, or `totalPaise` accepted** from client (BR-09 — server rejects unexpected fields via Zod `.strict()`!).

*Response `201 Created`:*
```json
{
  "data": {
    "orderId": "0194...",
    "orderNumber": "WB-014",
    "orderStatus": "PENDING_ACK",
    "paymentStatus": "UNPAID",
    "confirmedAt": null,
    "ackDeadlineAt": "2026-12-25T05:01:00.000Z",
    "subtotalPaise": 22000,
    "taxTotalPaise": 0,
    "totalPaise": 22000,
    "trackingToken": "<opaque-token>"
  },
  "meta": { "requestId": "req_01J..." }
}
```

### `POST /api/v1/staff/offline-sync/bills`
```json
{
  "deviceId": "0194...",
  "bills": [
    {
      "idempotencyKey": "5f0e...",
      "orderNumber": "D1-007",
      "businessDate": "2026-12-25",
      "financialYear": "2627",
      "sequenceNumber": 7,
      "invoiceNumber": "A1D1/2627/000007",
      "clientMenuVersionId": null,
      "clientMenuVersionNumber": 99,
      "issuedAtLocal": "2026-12-25T04:40:00.000Z",
      "createdByUserId": "0194...",
      "items": [
        {
          "menuItemId": "0194...",
          "itemNameSnapshot": "Cold Coffee",
          "unitPricePaiseSnapshot": 18000,
          "quantity": 1,
          "modifiers": [],
          "taxRateBpsSnapshot": 0,
          "lineTotalPaise": 18000
        }
      ],
      "totalPaise": 18000,
      "payments": [
        { "method": "CASH", "status": "PAID", "amountPaise": 10000 },
        { "method": "UPI", "status": "PAID", "amountPaise": 8000, "upiReference": "1234" }
      ]
    }
  ]
}
```
*Response `200 OK`:*
```json
{
  "data": {
    "batchId": "0194...",
    "status": "COMPLETED_WITH_FLAGS",
    "billsReceived": 1,
    "billsDeduped": 0,
    "billsFlagged": 1,
    "results": [
      {
        "idempotencyKey": "5f0e...",
        "orderId": "0194...",
        "deduped": false,
        "paymentStatus": "PAID",
        "flagged": true,
        "mismatchReason": "UNKNOWN_MENU_VERSION"
      }
    ]
  },
  "meta": { "requestId": "req_01J..." }
}
```

### `POST /api/v1/staff/day-end/:businessDate/close`
```json
{
  "countedCashPaise": 145000,
  "unsyncedBillsReportedCount": 0,
  "overrideReason": null,
  "notes": "All good"
}
```
