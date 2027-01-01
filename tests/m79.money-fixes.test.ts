import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { MockWhatsAppAdapter } from '../src/modules/whatsapp/whatsapp.adapter.js';
import { hashPassword } from '../src/shared/crypto.js';
import { createPrismaClient } from '../src/shared/db.js';
import { loadDotEnvIfPresent } from '../src/shared/env.js';
import { createLogger } from '../src/shared/logger.js';

loadDotEnvIfPresent('.env');

const testDbUrl = process.env.TEST_DATABASE_URL ?? '';
const testAdminDbUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? '';
const ORIGIN = 'http://127.0.0.1:3000';

function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const hit = list.find((c) => c.startsWith(`${name}=`));
  return hit ? (hit.slice(name.length + 1).split(';')[0] ?? '') : '';
}

function todayIst(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function yesterdayIst(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() - 24 * 60 * 60 * 1000));
}

describe('Money Fixes — Idempotent Expenses/Bills/Payments & Scoped Profit Refunds/Waivers', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeId: string;
  let deviceId: string;
  let item400Id: string;
  let item300Id: string;
  let item200Id: string;
  let item150Id: string;
  let rawMatCatId: string;
  let vendorId: string;

  const ownerEmail = `mfix-oa-${suffix}@test.local`;
  const pass = `MFixPass!${suffix}`;
  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];

  async function makeApp() {
    return buildApp({
      logger: createLogger('silent'),
      prisma,
      nodeEnv: 'development',
      whatsappAdapter: new MockWhatsAppAdapter({ nodeEnv: 'development' }),
      customerAuthConfig: {
        otpTtlMin: 5,
        customerSessionTtlHours: 168,
        consentNoticeVersion: '2026-12-v1',
      },
      allowedOrigins: [ORIGIN],
      cookieSecure: false,
      enableGlobalRateLimit: false,
      checkDatabaseReady: async () => true,
    });
  }

  async function loginStaff(app: Awaited<ReturnType<typeof makeApp>>, email: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier: email, password: pass },
    });
    expect(res.statusCode).toBe(200);
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    const cafe = await adminPrisma.cafe.create({
      data: {
        slug: `mfix-${suffix}`,
        name: 'Money Fix Cafe',
        invoiceCafeCode: 'F1',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    cafeId = cafe.id;
    createdCafeIds.push(cafeId);

    await adminPrisma.cafeSettings.create({
      data: { cafeId, payAtPickupEnabled: true, taxEnabled: false },
    });

    const pwHash = await hashPassword(pass);
    const owner = await adminPrisma.user.create({
      data: { email: ownerEmail, fullName: 'Owner', passwordHash: pwHash },
    });
    createdUserIds.push(owner.id);

    await adminPrisma.cafeMembership.create({
      data: { cafeId, userId: owner.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
    });

    const app = await makeApp();
    try {
      const cookie = await loginStaff(app, ownerEmail);
      deviceId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/devices',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: cookie },
          payload: { deviceCode: 'P1', label: 'POS 1', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
        })
      ).json().data.id as string;

      const catId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/menu/categories',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: cookie },
          payload: { name: 'All' },
        })
      ).json().data.id as string;

      const mkItem = async (name: string, price: number) =>
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/staff/menu/items',
            headers: { origin: ORIGIN },
            cookies: { zip_staff: cookie },
            payload: { categoryId: catId, name, basePricePaise: price },
          })
        ).json().data.id as string;

      item400Id = await mkItem('Item 400', 40000);
      item300Id = await mkItem('Item 300', 30000);
      item200Id = await mkItem('Item 200', 20000);
      item150Id = await mkItem('Item 150', 15000);

      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
      });

      const expCats = (
        await app.inject({
          method: 'GET',
          url: '/api/v1/staff/expense-categories',
          cookies: { zip_staff: cookie },
        })
      ).json().data.categories as Array<{ id: string; name: string }>;
      rawMatCatId = expCats.find((c) => c.name === 'Raw materials')!.id;

      vendorId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/vendors',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: cookie },
          payload: { name: 'Bean Co' },
        })
      ).json().data.id as string;
    } finally {
      await app.close();
    }
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await adminPrisma.staffSession.deleteMany({ where: { userId: { in: createdUserIds } } });
    }
    for (const id of createdCafeIds) {
      await adminPrisma.auditLog.deleteMany({ where: { cafeId: id } });
      await adminPrisma.vendorBillPayment.deleteMany({ where: { cafeId: id } });
      await adminPrisma.vendorBill.deleteMany({ where: { cafeId: id } });
      await adminPrisma.vendor.deleteMany({ where: { cafeId: id } });
      await adminPrisma.expense.deleteMany({ where: { cafeId: id } });
      await adminPrisma.expenseCategory.deleteMany({ where: { cafeId: id } });
      await adminPrisma.refund.deleteMany({ where: { cafeId: id } });
      await adminPrisma.payment.deleteMany({ where: { cafeId: id } });
      await adminPrisma.invoice.deleteMany({ where: { cafeId: id } });
      await adminPrisma.invoiceSeries.deleteMany({ where: { cafeId: id } });
      await adminPrisma.orderStatusEvent.deleteMany({ where: { cafeId: id } });
      await adminPrisma.orderItemModifier.deleteMany({ where: { cafeId: id } });
      await adminPrisma.orderItem.deleteMany({ where: { cafeId: id } });
      await adminPrisma.order.deleteMany({ where: { cafeId: id } });
      await adminPrisma.tableSession.deleteMany({ where: { cafeId: id } });
      await adminPrisma.dayEndClosing.deleteMany({ where: { cafeId: id } });
      await adminPrisma.menuItem.deleteMany({ where: { cafeId: id } });
      await adminPrisma.menuCategory.deleteMany({ where: { cafeId: id } });
      await adminPrisma.menuVersion.deleteMany({ where: { cafeId: id } });
      await adminPrisma.cafeTable.deleteMany({ where: { cafeId: id } });
      await adminPrisma.device.deleteMany({ where: { cafeId: id } });
      await adminPrisma.cafeSettings.deleteMany({ where: { cafeId: id } });
      await adminPrisma.cafeMembership.deleteMany({ where: { cafeId: id } });
      await adminPrisma.cafe.deleteMany({ where: { id } });
    }
    if (createdUserIds.length > 0) {
      await adminPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
    await adminPrisma.$disconnect();
  });

  it('enforces Idempotency-Key on expenses, vendor bills, and vendor bill payments (handles concurrent retries & conflicts)', async () => {
    const app = await makeApp();
    try {
      const cookie = await loginStaff(app, ownerEmail);
      const today = todayIst();

      // 1. Missing Idempotency-Key rejected
      const missingExp = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/expenses',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { categoryId: rawMatCatId, expenseDate: today, amountPaise: 10000, paymentMethod: 'CASH' },
      });
      expect(missingExp.statusCode).toBe(400);
      expect(missingExp.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      // 2. Simultaneous duplicate expense -> EXACTLY 1 saved (one 201, one 200)
      const expKey = randomUUID();
      const [e1, e2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/api/v1/staff/expenses',
          headers: { origin: ORIGIN, 'idempotency-key': expKey },
          cookies: { zip_staff: cookie },
          payload: { categoryId: rawMatCatId, expenseDate: today, amountPaise: 10000, paymentMethod: 'CASH', fromCashDrawer: true, note: 'Ice' },
        }),
        app.inject({
          method: 'POST',
          url: '/api/v1/staff/expenses',
          headers: { origin: ORIGIN, 'idempotency-key': expKey },
          cookies: { zip_staff: cookie },
          payload: { categoryId: rawMatCatId, expenseDate: today, amountPaise: 10000, paymentMethod: 'CASH', fromCashDrawer: true, note: 'Ice' },
        }),
      ]);
      expect([e1.statusCode, e2.statusCode].sort()).toEqual([200, 201]);
      expect(e1.json().data.id).toBe(e2.json().data.id);

      // Same key with DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
      const eConflict = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/expenses',
        headers: { origin: ORIGIN, 'idempotency-key': expKey },
        cookies: { zip_staff: cookie },
        payload: { categoryId: rawMatCatId, expenseDate: today, amountPaise: 12000, paymentMethod: 'CASH', fromCashDrawer: true, note: 'Ice' },
      });
      expect(eConflict.statusCode).toBe(409);
      expect(eConflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

      // 3. Vendor bill idempotency
      const missingBill = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/vendor-bills',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { vendorId, categoryId: rawMatCatId, billDate: today, amountPaise: 50000 },
      });
      expect(missingBill.statusCode).toBe(400);
      expect(missingBill.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const billKey = randomUUID();
      const [b1, b2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/api/v1/staff/vendor-bills',
          headers: { origin: ORIGIN, 'idempotency-key': billKey },
          cookies: { zip_staff: cookie },
          payload: { vendorId, categoryId: rawMatCatId, billDate: today, billNumber: 'BC-1', amountPaise: 50000 },
        }),
        app.inject({
          method: 'POST',
          url: '/api/v1/staff/vendor-bills',
          headers: { origin: ORIGIN, 'idempotency-key': billKey },
          cookies: { zip_staff: cookie },
          payload: { vendorId, categoryId: rawMatCatId, billDate: today, billNumber: 'BC-1', amountPaise: 50000 },
        }),
      ]);
      expect([b1.statusCode, b2.statusCode].sort()).toEqual([200, 201]);
      expect(b1.json().data.id).toBe(b2.json().data.id);
      const billId = b1.json().data.id as string;

      const bConflict = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/vendor-bills',
        headers: { origin: ORIGIN, 'idempotency-key': billKey },
        cookies: { zip_staff: cookie },
        payload: { vendorId, categoryId: rawMatCatId, billDate: today, billNumber: 'BC-2', amountPaise: 50000 },
      });
      expect(bConflict.statusCode).toBe(409);
      expect(bConflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

      // 4. Vendor bill payment idempotency
      const missingPay = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/vendor-bills/${billId}/payments`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { paidDate: today, amountPaise: 20000, paymentMethod: 'CASH', fromCashDrawer: true },
      });
      expect(missingPay.statusCode).toBe(400);
      expect(missingPay.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const payKey = randomUUID();
      const [p1, p2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/vendor-bills/${billId}/payments`,
          headers: { origin: ORIGIN, 'idempotency-key': payKey },
          cookies: { zip_staff: cookie },
          payload: { paidDate: today, amountPaise: 20000, paymentMethod: 'CASH', fromCashDrawer: true },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/vendor-bills/${billId}/payments`,
          headers: { origin: ORIGIN, 'idempotency-key': payKey },
          cookies: { zip_staff: cookie },
          payload: { paidDate: today, amountPaise: 20000, paymentMethod: 'CASH', fromCashDrawer: true },
        }),
      ]);
      expect([p1.statusCode, p2.statusCode].sort()).toEqual([200, 201]);
      expect(p1.json().data.payment.id).toBe(p2.json().data.payment.id);
      expect(p1.json().data.bill.pendingPaise).toBe(30000);
      expect(p2.json().data.bill.pendingPaise).toBe(30000);

      const pConflict = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/vendor-bills/${billId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': payKey },
        cookies: { zip_staff: cookie },
        payload: { paidDate: today, amountPaise: 25000, paymentMethod: 'CASH', fromCashDrawer: true },
      });
      expect(pConflict.statusCode).toBe(409);
      expect(pConflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

      // Confirm DB counts: strictly 1 expense, 1 bill, 1 payment!
      expect(await adminPrisma.expense.count({ where: { cafeId } })).toBe(1);
      expect(await adminPrisma.vendorBill.count({ where: { cafeId } })).toBe(1);
      expect(await adminPrisma.vendorBillPayment.count({ where: { cafeId } })).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('subtracts ONLY refunds and waivers belonging to orders/bills counted in sales (incl. later-date refunds), keeping day-end & payment split unchanged', async () => {
    const app = await makeApp();
    try {
      const cookie = await loginStaff(app, ownerEmail);
      const today = todayIst();
      const yesterday = yesterdayIst();

      // (a) Countable order A: Rs 400 CASH, COMPLETED, partial refund Rs 50 -> counts in sales (40000), refund reduces profit (5000)
      const oAId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item400Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oAId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: cookie } });
      const payA = (
        await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${oAId}/settle`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { method: 'CASH', deviceId },
        })
      ).json().data.payment.id as string;
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${payA}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { method: 'CASH', amountPaise: 5000, reason: 'Partial goodwill refund' },
      });

      // (b) CANCELLED order B: Rs 300 CASH paid, then CANCELLED, then refunded Rs 300 -> EXCLUDED from sales, refund must NOT reduce profit!
      const oBId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item300Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;
      const payB = (
        await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${oBId}/payments`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { method: 'CASH', amountPaise: 30000 },
        })
      ).json().data.payment.id as string;
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oBId}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { reason: 'OUT_OF_STOCK', note: 'Ran out' },
      });
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${payB}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { method: 'CASH', amountPaise: 30000, reason: 'Cancelled order refund' },
      });

      // (c) UNCOUNTED (PREPARING) order C: Rs 200 WAIVED (not completed!) -> NOT in sales, waiver must NOT reduce profit!
      const oCId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item200Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oCId}/waive`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { reason: 'Test uncompleted waive' },
      });

      // (d) COUNTABLE order D: Rs 150, READY -> WAIVED -> COMPLETED -> IN sales (15000), waiver MUST reduce profit (15000)!
      const oDId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item150Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oDId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: cookie } });
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oDId}/waive`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { reason: 'Owner comp' },
      });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oDId}/complete`, headers: { origin: ORIGIN }, cookies: { zip_staff: cookie } });

      // (e) Refund TODAY for YESTERDAY's countable sale (Rs 150): NOT in today's sales, IS in today's refunds & reduces today's profit!
      const oYId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item150Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oYId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: cookie } });
      const payY = (
        await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${oYId}/settle`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { method: 'CARD', cardConfirmed: true, deviceId },
        })
      ).json().data.payment.id as string;
      // Move yesterday's order & payment to yesterday so only the REFUND is today!
      await adminPrisma.order.update({
        where: { id: oYId },
        data: { businessDate: new Date(`${yesterday}T00:00:00.000Z`) },
      });
      await adminPrisma.payment.update({
        where: { id: payY },
        data: { createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      });
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${payY}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { method: 'CARD', amountPaise: 15000, reason: 'Next-day refund on yesterday sale' },
      });

      // Add a dedicated expense (Rs 100 = 10000 paise) so profit is computed independently
      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/expenses',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cookie },
        payload: { categoryId: rawMatCatId, expenseDate: today, amountPaise: 10000, paymentMethod: 'BANK', note: 'Test 2 expense' },
      });

      const [deRes, dashRes] = await Promise.all([
        app.inject({ method: 'GET', url: `/api/v1/staff/day-end/${today}`, cookies: { zip_staff: cookie } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/dashboard?date=${today}`, cookies: { zip_staff: cookie } }),
      ]);
      const de = deRes.json().data;
      const dash = dashRes.json().data;

      // Today's sales = oA (40000) + oD (15000) = 55000 (oB cancelled, oC uncompleted waive, oY yesterday excluded)
      expect(dash.salesPaise).toBe(55000);
      expect(de.totalSalesPaise).toBe('55000');

      // Day-end & payment split remain UNCHANGED (ALL refunds 5000+30000+15000=50000, ALL waivers 20000+15000=35000)
      expect(de.totalRefundsPaise).toBe(50000);
      expect(dash.refundsPaise).toBe(50000);
      expect(de.totalWaivedPaise).toBe(35000);
      expect(dash.waivedPaise).toBe(35000);
      expect(dash.paymentSplit.cash.netPaise).toBe(de.expectedCashPaise + de.drawerCashOutPaise);
      expect(dash.paymentSplit.card.netPaise).toBe(de.expectedCardPaise);

      // Profit subtracts ONLY countable refunds (5000 + 15000 = 20000) and countable waivers (15000)!
      // (Cancelled order B refund 30000 and uncompleted order C waive 20000 MUST NOT reduce profit!)
      expect(dash.profit.status).toBe('ESTIMATED');
      expect(dash.profit.refundsSubtractedPaise).toBe(20000);
      expect(dash.profit.waivedSubtractedPaise).toBe(15000);
      expect(dash.profit.amountPaise).toBe(55000 - 0 - 20000 - 15000 - dash.expenses.amountPaise);
    } finally {
      await app.close();
    }
  });
});
