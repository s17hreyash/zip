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

describe('M7.9 (Phase b) — Expenses, Vendors, Vendor Bills, Part Payments, Drawer Cash & Estimated Profit', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeBId: string;
  let deviceAId: string;
  let item400Id: string;

  const ownerAEmail = `m79-oa-${suffix}@test.local`;
  const mgrAEmail = `m79-ma-${suffix}@test.local`;
  const staffAEmail = `m79-sa-${suffix}@test.local`;
  const ownerBEmail = `m79-ob-${suffix}@test.local`;
  const pass = `M79Pass!${suffix}`;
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

    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: `m79-a-${suffix}`,
        name: 'M79 Cafe A',
        invoiceCafeCode: 'E1',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: {
        slug: `m79-b-${suffix}`,
        name: 'M79 Cafe B',
        invoiceCafeCode: 'E2',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    await adminPrisma.cafeSettings.createMany({
      data: [
        { cafeId: cafeAId, payAtPickupEnabled: true, taxEnabled: true, taxPricingMode: 'INCLUSIVE', defaultGstBps: 500 },
        { cafeId: cafeBId, payAtPickupEnabled: true, taxEnabled: false },
      ],
    });

    const pwHash = await hashPassword(pass);
    const [uOA, uMA, uSA, uOB] = await Promise.all([
      adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'Owner A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: mgrAEmail, fullName: 'Manager A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: staffAEmail, fullName: 'Barista A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'Owner B', passwordHash: pwHash } }),
    ]);
    createdUserIds.push(uOA.id, uMA.id, uSA.id, uOB.id);

    await adminPrisma.cafeMembership.createMany({
      data: [
        { cafeId: cafeAId, userId: uOA.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeAId, userId: uMA.id, role: 'MANAGER', status: 'ACTIVE', acceptedAt: new Date() },
        // Deliberate override to prove server STILL blocks BARISTA_STAFF
        {
          cafeId: cafeAId,
          userId: uSA.id,
          role: 'BARISTA_STAFF',
          status: 'ACTIVE',
          acceptedAt: new Date(),
          permissionsJson: { 'expenses.manage': true },
        },
        { cafeId: cafeBId, userId: uOB.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    const app = await makeApp();
    try {
      const ownerA = await loginStaff(app, ownerAEmail);
      deviceAId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/devices',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { deviceCode: 'P1', label: 'POS 1', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
        })
      ).json().data.id as string;

      const catId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/menu/categories',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { name: 'All' },
        })
      ).json().data.id as string;

      item400Id = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/menu/items',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { categoryId: catId, name: 'Brunch Combo', basePricePaise: 40000 },
        })
      ).json().data.id as string;

      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/staff/menu/publish',
            headers: { origin: ORIGIN },
            cookies: { zip_staff: ownerA },
          })
        ).statusCode,
      ).toBe(201);
    } finally {
      await app.close();
    }
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await adminPrisma.staffSession.deleteMany({ where: { userId: { in: createdUserIds } } });
    }
    for (const cafeId of createdCafeIds) {
      await adminPrisma.auditLog.deleteMany({ where: { cafeId } });
      await adminPrisma.vendorBillPayment.deleteMany({ where: { cafeId } });
      await adminPrisma.vendorBill.deleteMany({ where: { cafeId } });
      await adminPrisma.vendor.deleteMany({ where: { cafeId } });
      await adminPrisma.expense.deleteMany({ where: { cafeId } });
      await adminPrisma.expenseCategory.deleteMany({ where: { cafeId } });
      await adminPrisma.refund.deleteMany({ where: { cafeId } });
      await adminPrisma.payment.deleteMany({ where: { cafeId } });
      await adminPrisma.invoice.deleteMany({ where: { cafeId } });
      await adminPrisma.invoiceSeries.deleteMany({ where: { cafeId } });
      await adminPrisma.orderStatusEvent.deleteMany({ where: { cafeId } });
      await adminPrisma.orderItemModifier.deleteMany({ where: { cafeId } });
      await adminPrisma.orderItem.deleteMany({ where: { cafeId } });
      await adminPrisma.order.deleteMany({ where: { cafeId } });
      await adminPrisma.tableSession.deleteMany({ where: { cafeId } });
      await adminPrisma.dayEndClosing.deleteMany({ where: { cafeId } });
      await adminPrisma.menuItem.deleteMany({ where: { cafeId } });
      await adminPrisma.menuCategory.deleteMany({ where: { cafeId } });
      await adminPrisma.menuVersion.deleteMany({ where: { cafeId } });
      await adminPrisma.cafeTable.deleteMany({ where: { cafeId } });
      await adminPrisma.device.deleteMany({ where: { cafeId } });
      await adminPrisma.cafeSettings.deleteMany({ where: { cafeId } });
      await adminPrisma.cafeMembership.deleteMany({ where: { cafeId } });
      await adminPrisma.cafe.deleteMany({ where: { id: cafeId } });
    }
    if (createdUserIds.length > 0) {
      await adminPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
    await adminPrisma.$disconnect();
  });

  it('handles categories, expenses, vendor bills, part payments without double-counting, drawer cash in day-end, cancellation, RBAC, profit formula & cafe isolation', async () => {
    const app = await makeApp();
    try {
      const ownerA = await loginStaff(app, ownerAEmail);
      const mgrA = await loginStaff(app, mgrAEmail);
      const staffA = await loginStaff(app, staffAEmail);
      const ownerB = await loginStaff(app, ownerBEmail);
      const today = todayIst();
      const month = today.slice(0, 7);

      // 1. RBAC: BARISTA_STAFF blocked everywhere even with override
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/expenses', cookies: { zip_staff: staffA } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/vendors', cookies: { zip_staff: staffA } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/vendor-bills', cookies: { zip_staff: staffA } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/expense-categories', cookies: { zip_staff: staffA } })).statusCode).toBe(403);

      // 2. Dashboard before ANY expenses -> "Not added yet" (never Rs 0)
      const beforeDash = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/reports/dashboard?date=${today}`,
        cookies: { zip_staff: ownerA },
      });
      expect(beforeDash.statusCode).toBe(200);
      expect(beforeDash.json().data.expenses.status).toBe('NOT_ADDED_YET');
      expect(beforeDash.json().data.expenses.amountPaise).toBeNull();
      expect(beforeDash.json().data.profit.status).toBe('NOT_ADDED_YET');
      expect(beforeDash.json().data.profit.amountPaise).toBeNull();

      // 3. Default categories seeded + custom category
      const catRes = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/expense-categories',
        cookies: { zip_staff: mgrA },
      });
      expect(catRes.statusCode).toBe(200);
      const cats = catRes.json().data.categories as Array<{ id: string; name: string }>;
      expect(cats.map((c) => c.name)).toEqual(
        expect.arrayContaining(['Rent', 'Utilities', 'Raw materials', 'Salary', 'Other']),
      );
      const rawMatId = cats.find((c) => c.name === 'Raw materials')!.id;

      const customCatRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/expense-categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Packaging' },
      });
      expect(customCatRes.statusCode).toBe(201);
      const packagingCatId = customCatRes.json().data.id as string;

      // Duplicate case-insensitive rejected
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/staff/expense-categories',
            headers: { origin: ORIGIN },
            cookies: { zip_staff: ownerA },
            payload: { name: 'packaging' },
          })
        ).statusCode,
      ).toBe(409);

      // 4. Create a CASH order sale (Rs 400.00 = 40000 paise)
      const ordId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: ownerA },
          payload: { deviceId: deviceAId, items: [{ menuItemId: item400Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/orders/${ordId}/settle`,
            headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
            cookies: { zip_staff: ownerA },
            payload: { method: 'CASH', deviceId: deviceAId },
          })
        ).statusCode,
      ).toBe(201);

      // 5. Reject fromCashDrawer=true on non-CASH payment method
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/staff/expenses',
            headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
            cookies: { zip_staff: ownerA },
            payload: {
              categoryId: packagingCatId,
              expenseDate: today,
              amountPaise: 5000,
              paymentMethod: 'BANK',
              fromCashDrawer: true,
            },
          })
        ).statusCode,
      ).toBe(400);

      // 6. Add expenses:
      // - CASH from drawer: 10000 (Packaging)
      // - BANK (NOT drawer): 4000 (Utilities / Packaging)
      // - To-be-cancelled CASH from drawer: 3000
      const exp1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/expenses',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: {
          categoryId: packagingCatId,
          expenseDate: today,
          amountPaise: 10000,
          paymentMethod: 'CASH',
          fromCashDrawer: true,
          note: 'Paper cups',
        },
      });
      expect(exp1.statusCode).toBe(201);

      const exp2 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/expenses',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: mgrA },
        payload: {
          categoryId: packagingCatId,
          expenseDate: today,
          amountPaise: 4000,
          paymentMethod: 'BANK',
          note: 'Napkins transfer',
        },
      });
      expect(exp2.statusCode).toBe(201);

      const expCancelRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/expenses',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: {
          categoryId: packagingCatId,
          expenseDate: today,
          amountPaise: 3000,
          paymentMethod: 'CASH',
          fromCashDrawer: true,
          note: 'Wrong duplicate',
        },
      });
      const expCancelId = expCancelRes.json().data.id as string;

      // Cancel wrong expense (soft cancel w/ reason, NO hard delete)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/expenses/${expCancelId}/cancel`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: ownerA },
            payload: { reason: 'Duplicate entry' },
          })
        ).statusCode,
      ).toBe(200);

      // Still exists in DB with CANCELLED status
      const cancelledRow = await adminPrisma.expense.findUnique({ where: { id: expCancelId } });
      expect(cancelledRow?.status).toBe('CANCELLED');
      expect(cancelledRow?.cancelReason).toBe('Duplicate entry');

      // 7. Vendor & Bill (Rs 500 = 50000 paise on billDate = today) -> counts ONCE as expense
      const vRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/vendors',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Dairy Farm', phone: '+919999988888' },
      });
      expect(vRes.statusCode).toBe(201);
      const vendorId = vRes.json().data.id as string;

      const billRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/vendor-bills',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: {
          vendorId,
          categoryId: rawMatId,
          billDate: today,
          billNumber: 'DF-101',
          amountPaise: 50000,
        },
      });
      expect(billRes.statusCode).toBe(201);
      const billId = billRes.json().data.id as string;

      // Part pay 1: CASH from drawer 20000 -> pending = 30000 (MUST NOT double-count as expense!)
      const p1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/vendor-bills/${billId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: {
          paidDate: today,
          amountPaise: 20000,
          paymentMethod: 'CASH',
          fromCashDrawer: true,
        },
      });
      expect(p1.statusCode).toBe(201);
      expect(p1.json().data.bill.pendingPaise).toBe(30000);
      const p1Id = p1.json().data.payment.id as string;

      // Part pay 2: BANK 15000 -> pending = 15000
      const p2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/vendor-bills/${billId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: mgrA },
        payload: { paidDate: today, amountPaise: 15000, paymentMethod: 'BANK' },
      });
      expect(p2.statusCode).toBe(201);
      expect(p2.json().data.bill.pendingPaise).toBe(15000);

      // Overpayment 15001 -> 409 OVERPAYMENT_NOT_ALLOWED
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/vendor-bills/${billId}/payments`,
            headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
            cookies: { zip_staff: ownerA },
            payload: { paidDate: today, amountPaise: 15001, paymentMethod: 'UPI' },
          })
        ).statusCode,
      ).toBe(409);

      // Cannot cancel vendor bill while active payments exist
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/vendor-bills/${billId}/cancel`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: ownerA },
            payload: { reason: 'Try cancel with payments' },
          })
        ).statusCode,
      ).toBe(409);

      // Vendor pending total matches 15000
      const vendorsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/vendors',
        cookies: { zip_staff: ownerA },
      });
      const vRow = (vendorsRes.json().data.vendors as Array<{ id: string; totalPendingPaise: number; totalPaidPaise: number }>).find((v) => v.id === vendorId);
      expect(vRow?.totalPaidPaise).toBe(35000);
      expect(vRow?.totalPendingPaise).toBe(15000);

      // 8. Check Day-End:
      // Cash sales = 40000
      // Drawer cash out = 10000 (exp1) + 20000 (vendor p1) = 30000 (cancelled exp3 & bank payments excluded!)
      // Expected cash = 40000 - 30000 = 10000
      const deRes = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/day-end/${today}`,
        cookies: { zip_staff: ownerA },
      });
      expect(deRes.statusCode).toBe(200);
      expect(deRes.json().data.drawerCashOutPaise).toBe(30000);
      expect(deRes.json().data.expectedCashPaise).toBe(10000);

      // 9. Check Dashboard & Monthly Report:
      // Total expenses = 10000 (exp1) + 4000 (exp2) + 50000 (bill ONCE, NO payments!) = 64000
      // Estimated profit = sales - tax - refunds - waived - expenses
      const [dashRes, monthRes, dashBRes] = await Promise.all([
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/dashboard?date=${today}`, cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/monthly?month=${month}`, cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/dashboard?date=${today}`, cookies: { zip_staff: ownerB } }),
      ]);
      const dash = dashRes.json().data;
      const mo = monthRes.json().data;

      expect(dash.expenses.status).toBe('RECORDED');
      expect(dash.expenses.amountPaise).toBe(64000);
      expect(mo.expenses.amountPaise).toBe(64000);
      expect(dash.drawerCashOutPaise).toBe(30000);
      expect(dash.expectedCashInDrawerPaise).toBe(10000);

      const expectedProfit = dash.salesPaise - dash.taxPaise - dash.refundsPaise - dash.waivedPaise - 64000;
      expect(dash.profit.status).toBe('ESTIMATED');
      expect(dash.profit.formula).toBe('sales - tax - refunds - waived - expenses');
      expect(dash.profit.amountPaise).toBe(expectedProfit);
      expect(mo.profit.amountPaise).toBe(expectedProfit);

      expect(dash.expensesByCategory).toEqual([
        { categoryId: rawMatId, name: 'Raw materials', amountPaise: 50000, count: 1 },
        { categoryId: packagingCatId, name: 'Packaging', amountPaise: 14000, count: 2 },
      ]);

      // Cancel vendor payment p1 -> drawerCashOut drops to 10000, pending goes back up to 35000
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/vendor-bill-payments/${p1Id}/cancel`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: ownerA },
            payload: { reason: 'Entered wrong mode' },
          })
        ).statusCode,
      ).toBe(200);
      const deAfter = await app.inject({ method: 'GET', url: `/api/v1/staff/day-end/${today}`, cookies: { zip_staff: ownerA } });
      expect(deAfter.json().data.drawerCashOutPaise).toBe(10000);
      expect(deAfter.json().data.expectedCashPaise).toBe(30000);

      // 10. Cross-cafe isolation: Cafe B sees nothing and gets 404 on Cafe A IDs
      expect(dashBRes.json().data.expenses.status).toBe('NOT_ADDED_YET');
      expect(dashBRes.json().data.profit.status).toBe('NOT_ADDED_YET');
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/expenses/${expCancelId}/cancel`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: ownerB },
            payload: { reason: 'Cross cafe try' },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/vendor-bills/${billId}/payments`,
            headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
            cookies: { zip_staff: ownerB },
            payload: { paidDate: today, amountPaise: 1000, paymentMethod: 'CASH' },
          })
        ).statusCode,
      ).toBe(404);

      // 11. /test/expenses screen served with strict CSP
      const pageRes = await app.inject({ method: 'GET', url: '/test/expenses' });
      expect(pageRes.statusCode).toBe(200);
      expect(pageRes.headers['content-security-policy']).toContain("style-src 'self'");
    } finally {
      await app.close();
    }
  });
});
