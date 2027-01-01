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

describe('M7.8 — Owner Dashboard & Monthly Report (Day-End Parity, RBAC & Cross-Cafe Isolation)', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeBId: string;
  let deviceAId: string;
  let tableAId: string;
  let latteId: string;
  let muffinId: string;

  const ownerAEmail = `m78-oa-${suffix}@test.local`;
  const mgrAEmail = `m78-ma-${suffix}@test.local`;
  const staffAEmail = `m78-sa-${suffix}@test.local`;
  const ownerBEmail = `m78-ob-${suffix}@test.local`;
  const pass = `M78Pass!${suffix}`;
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
        slug: `m78-a-${suffix}`,
        name: 'M78 Cafe A',
        invoiceCafeCode: 'R1',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: {
        slug: `m78-b-${suffix}`,
        name: 'M78 Cafe B',
        invoiceCafeCode: 'R2',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    await adminPrisma.cafeSettings.createMany({
      data: [
        {
          cafeId: cafeAId,
          payAtPickupEnabled: true,
          taxEnabled: true,
          taxPricingMode: 'INCLUSIVE',
          defaultGstBps: 500,
          maxManagerDiscountBps: 2000,
          maxManagerDiscountPaise: 50000,
        },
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
        // Deliberately grant reports.read override to verify server STILL blocks BARISTA_STAFF!
        {
          cafeId: cafeAId,
          userId: uSA.id,
          role: 'BARISTA_STAFF',
          status: 'ACTIVE',
          acceptedAt: new Date(),
          permissionsJson: { 'reports.read': true },
        },
        { cafeId: cafeBId, userId: uOB.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    const app = await makeApp();
    try {
      const ownerA = await loginStaff(app, ownerAEmail);
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { deviceCode: 'P1', label: 'POS 1', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
      });
      deviceAId = devRes.json().data.id as string;

      const tblRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { tableLabel: 'T1', area: 'Main' },
      });
      tableAId = tblRes.json().data.id as string;

      const catRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'All' },
      });
      const catId = catRes.json().data.id as string;

      const lRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { categoryId: catId, name: 'Latte', basePricePaise: 20000 },
      });
      latteId = lRes.json().data.id as string;

      const mRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { categoryId: catId, name: 'Muffin', basePricePaise: 15000 },
      });
      muffinId = mRes.json().data.id as string;

      const pubRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
      });
      expect(pubRes.statusCode).toBe(201);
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

  it('enforces Owner/Manager-only access and matches day-end totals across split, discount, refund, waived, cancelled, unpaid & cross-cafe cases', async () => {
    const app = await makeApp();
    try {
      const ownerA = await loginStaff(app, ownerAEmail);
      const mgrA = await loginStaff(app, mgrAEmail);
      const staffA = await loginStaff(app, staffAEmail);
      const ownerB = await loginStaff(app, ownerBEmail);

      // 1. Access control
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/reports/dashboard' })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/reports/dashboard', cookies: { zip_staff: staffA } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/reports/monthly', cookies: { zip_staff: staffA } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/reports/dashboard?date=bad', cookies: { zip_staff: ownerA } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/reports/monthly?month=2026-13', cookies: { zip_staff: ownerA } })).statusCode).toBe(400);

      // 2. Build realistic day mix in Cafe A:
      // (a) Counter order: 1x Latte (20000), 10% discount -> 18000, split CASH 8000 + UPI 10000, READY -> COMPLETED
      const o1Res = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      const o1Id = o1Res.json().data.orderId as string;
      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/discount`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { discountType: 'PERCENT_BPS', discountValue: 1000, reason: 'Regular guest' },
      })).statusCode).toBe(200);
      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/ready`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
      })).statusCode).toBe(200);
      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CASH', amountPaise: 8000, deviceId: deviceAId },
      })).statusCode).toBe(201);
      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'UPI', upiConfirmed: true, amountPaise: 10000, deviceId: deviceAId },
      })).statusCode).toBe(201);

      // (b) Table session (2 rounds -> MUST count as 1 bill!): 1x Latte (20000) + 2x Muffin (30000) = 50000,
      // flat discount 5000 -> 45000, split CASH 15000 + CARD 30000, partial CARD refund 4000
      const t1Res = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableAId}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      const t1OrdId = t1Res.json().data.orderId as string;
      const sessionId = t1Res.json().data.tableSessionId as string;

      const t2Res = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableAId}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: muffinId, quantity: 2 }] },
      });
      const t2OrdId = t2Res.json().data.orderId as string;

      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/discount`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { discountType: 'FLAT_PAISE', discountValue: 5000, reason: 'Group promo' },
      })).statusCode).toBe(200);
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t1OrdId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t2OrdId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerA } });

      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CASH', amountPaise: 15000, deviceId: deviceAId },
      })).statusCode).toBe(201);
      const cardPayRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', cardConfirmed: true, amountPaise: 30000, deviceId: deviceAId },
      });
      expect(cardPayRes.statusCode).toBe(201);
      const cardPayId = cardPayRes.json().data.payment.id as string;

      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${cardPayId}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', amountPaise: 4000, reason: 'Partial card refund' },
      })).statusCode).toBe(201);

      // (c) Standalone order waived (COMPLETED + WAIVED 15000)
      const oWRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: muffinId, quantity: 1 }] },
      });
      const oWId = oWRes.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oWId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerA } });
      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oWId}/waive`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { reason: 'Owner comp' },
      })).statusCode).toBe(200);
      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oWId}/complete`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
      })).statusCode).toBe(200);

      // (d) Cancelled order (must be EXCLUDED from sales & items)
      const oCRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: latteId, quantity: 5 }] },
      });
      const oCId = oCRes.json().data.orderId as string;
      expect((await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oCId}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { reason: 'OUT_OF_STOCK', note: 'Cancelled test order' },
      })).statusCode).toBe(200);

      // (e) Open unpaid order (must be EXCLUDED from sales & items)
      const oURes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: latteId, quantity: 3 }] },
      });
      expect(oURes.statusCode).toBe(201);

      // 3. Compare Dashboard & Monthly Report vs Day-End Preview
      const today = todayIst();
      const month = today.slice(0, 7);

      const [dayEndRes, dashOwnerRes, dashMgrRes, monthRes, dashCafeBRes, monthCafeBRes] = await Promise.all([
        app.inject({ method: 'GET', url: `/api/v1/staff/day-end/${today}`, cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/dashboard?date=${today}`, cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/dashboard?date=${today}`, cookies: { zip_staff: mgrA } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/monthly?month=${month}`, cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/dashboard?date=${today}`, cookies: { zip_staff: ownerB } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/monthly?month=${month}`, cookies: { zip_staff: ownerB } }),
      ]);

      expect(dayEndRes.statusCode).toBe(200);
      expect(dashOwnerRes.statusCode).toBe(200);
      expect(dashMgrRes.statusCode).toBe(200);
      expect(monthRes.statusCode).toBe(200);
      expect(dashCafeBRes.statusCode).toBe(200);
      expect(monthCafeBRes.statusCode).toBe(200);

      const de = dayEndRes.json().data;
      const dash = dashOwnerRes.json().data;
      const mo = monthRes.json().data;

      // Exact paise parity with Day-End (18000 + 45000 + 15000 = 78000!)
      expect(dash.salesPaise).toBe(78000);
      expect(dash.salesPaiseString).toBe(de.totalSalesPaise);
      expect(dash.taxPaise.toString()).toBe(de.totalTaxPaise);
      expect(dash.paymentSplit.cash.netPaise).toBe(de.expectedCashPaise);
      expect(dash.paymentSplit.upi.netPaise).toBe(de.expectedUpiPaise);
      expect(dash.paymentSplit.card.netPaise).toBe(de.expectedCardPaise);
      expect(dash.paymentSplit.card.netPaise).toBe(26000); // 30000 - 4000 refund
      expect(dash.refundsPaise).toBe(de.totalRefundsPaise);
      expect(dash.waivedPaise).toBe(de.totalWaivedPaise);

      // Bill count = 1 counter + 1 table session (2 rounds) + 1 waived = 3 bills!
      expect(dash.billCount).toBe(3);
      expect(dash.averageBillPaise).toBe(26000); // 78000 / 3
      expect(dash.cancelledOrderCount).toBe(1);
      expect(dash.openOrderCount).toBe(1);

      // Expenses & profit NEVER Rs 0, explicitly "Not added yet"
      expect(dash.expenses).toEqual({ status: 'NOT_ADDED_YET', label: 'Not added yet', amountPaise: null });
      expect(dash.profit).toEqual({
        status: 'NOT_ADDED_YET',
        label: 'Not added yet',
        formula: 'sales - tax - refunds - waived - expenses',
        refundsSubtractedPaise: 4000,
        waivedSubtractedPaise: 15000,
        amountPaise: null,
      });
      expect(mo.expenses).toEqual({ status: 'NOT_ADDED_YET', label: 'Not added yet', amountPaise: null });
      expect(mo.profit).toEqual({
        status: 'NOT_ADDED_YET',
        label: 'Not added yet',
        formula: 'sales - tax - refunds - waived - expenses',
        refundsSubtractedPaise: 4000,
        waivedSubtractedPaise: 15000,
        amountPaise: null,
      });

      // Hourly sum === daily total === monthly total === channel split sum
      const hourlySum = (dash.salesByHour as Array<{ salesPaise: number }>).reduce((s, h) => s + h.salesPaise, 0);
      expect(hourlySum).toBe(dash.salesPaise);

      const dailySum = (mo.salesByDay as Array<{ salesPaise: number }>).reduce((s, d) => s + d.salesPaise, 0);
      expect(dailySum).toBe(mo.salesPaise);
      expect(mo.salesPaise).toBe(dash.salesPaise);

      const todayRow = (mo.salesByDay as Array<{ date: string; salesPaise: number }>).find((d) => d.date === today);
      expect(todayRow?.salesPaise).toBe(dash.salesPaise);

      const channelSum = (mo.byOrderType as Array<{ salesPaise: number }>).reduce((s, c) => s + c.salesPaise, 0);
      expect(channelSum).toBe(mo.salesPaise);

      // Cancelled (5x Latte) and open (3x Latte) MUST NOT appear in top items!
      const latteRow = (dash.topItems as Array<{ name: string; quantity: number }>).find((i) => i.name === 'Latte');
      const muffinRow = (dash.topItems as Array<{ name: string; quantity: number }>).find((i) => i.name === 'Muffin');
      expect(latteRow?.quantity).toBe(2); // 1 counter + 1 dine-in
      expect(muffinRow?.quantity).toBe(3); // 2 dine-in + 1 waived

      // Manager sees identical numbers to Owner
      expect(dashMgrRes.json().data.salesPaise).toBe(dash.salesPaise);

      // Cross-cafe isolation: Cafe B Owner sees strictly zeros
      expect(dashCafeBRes.json().data.salesPaise).toBe(0);
      expect(dashCafeBRes.json().data.billCount).toBe(0);
      expect(dashCafeBRes.json().data.topItems).toEqual([]);
      expect(monthCafeBRes.json().data.salesPaise).toBe(0);
      expect(monthCafeBRes.json().data.bestSellers).toEqual([]);

      // Dashboard HTML screen is served with strict CSP
      const pageRes = await app.inject({ method: 'GET', url: '/test/dashboard' });
      expect(pageRes.statusCode).toBe(200);
      expect(pageRes.headers['content-security-policy']).toContain("style-src 'self'");
    } finally {
      await app.close();
    }
  });
});
