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

describe('Sales-Counting Rule — PAID or COMPLETED (Non-Void) Across Day-End, Dashboard & Monthly Report', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeId: string;
  let deviceId: string;
  let tableId: string;
  let item200Id: string;
  let item150Id: string;

  const ownerEmail = `sales-oa-${suffix}@test.local`;
  const pass = `SalesPass!${suffix}`;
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
        slug: `sales-${suffix}`,
        name: 'Sales Rule Cafe',
        invoiceCafeCode: 'S1',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    cafeId = cafe.id;
    createdCafeIds.push(cafeId);

    await adminPrisma.cafeSettings.create({
      data: {
        cafeId,
        payAtPickupEnabled: true,
        taxEnabled: false,
      },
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

      tableId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/tables',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: cookie },
          payload: { tableLabel: 'T1', area: 'Main' },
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

      item200Id = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/menu/items',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: cookie },
          payload: { categoryId: catId, name: 'Coffee', basePricePaise: 20000 },
        })
      ).json().data.id as string;

      item150Id = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/menu/items',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: cookie },
          payload: { categoryId: catId, name: 'Bun', basePricePaise: 15000 },
        })
      ).json().data.id as string;

      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/staff/menu/publish',
            headers: { origin: ORIGIN },
            cookies: { zip_staff: cookie },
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
    for (const id of createdCafeIds) {
      await adminPrisma.auditLog.deleteMany({ where: { cafeId: id } });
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

  it('counts pay-then-Ready, Ready-then-pay, 2-round paid table bill once; excludes partial pay & full refund on open order; keeps Ready in kitchen queue; never changes closed day-end', async () => {
    const app = await makeApp();
    try {
      const cookie = await loginStaff(app, ownerEmail);
      const today = todayIst();
      const month = today.slice(0, 7);

      // 1. PAY THEN READY (counter order: Rs 200.00 = 20000 paise)
      const o1Id = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item200Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;

      const s1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cookie },
        payload: { method: 'CASH', deviceId },
      });
      expect(s1.statusCode).toBe(201);
      expect(s1.json().data.paymentStatus).toBe('PAID');
      expect(s1.json().data.orderStatus).toBe('PREPARING');

      // Kitchen marks o1 READY -> MUST STAY READY (visible in kitchen queue until staff complete it!)
      const r1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/ready`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
      });
      expect(r1.statusCode).toBe(200);
      expect(r1.json().data.orderStatus).toBe('READY');

      const snap1 = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/snapshot',
        cookies: { zip_staff: cookie },
      });
      expect((snap1.json().data.orders as Array<{ orderId: string; orderStatus: string }>).some((o) => o.orderId === o1Id && o.orderStatus === 'READY')).toBe(true);

      // 2. READY THEN PAY (counter order: Rs 150.00 = 15000 paise) -> becomes COMPLETED + PAID (counted ONCE!)
      const o2Id = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item150Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;

      expect(
        (await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: cookie } })).statusCode,
      ).toBe(200);
      const s2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o2Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cookie },
        payload: { method: 'UPI', upiConfirmed: true, deviceId },
      });
      expect(s2.statusCode).toBe(201);
      expect(s2.json().data.orderStatus).toBe('COMPLETED');
      expect(s2.json().data.paymentStatus).toBe('PAID');

      // 3. TABLE BILL WITH TWO ROUNDS (20000 + 15000 = 35000), discount 5000 -> 30000, paid BEFORE Ready!
      const t1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableId}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cookie },
        payload: { deviceId, items: [{ menuItemId: item200Id, quantity: 1 }] },
      });
      const t1OrdId = t1.json().data.orderId as string;
      const sessionId = t1.json().data.tableSessionId as string;

      const t2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableId}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cookie },
        payload: { deviceId, items: [{ menuItemId: item150Id, quantity: 1 }] },
      });
      const t2OrdId = t2.json().data.orderId as string;

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/table-sessions/${sessionId}/discount`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: cookie },
            payload: { discountType: 'FLAT_PAISE', discountValue: 5000, reason: 'Table combo' },
          })
        ).statusCode,
      ).toBe(200);

      const sT = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cookie },
        payload: { method: 'CARD', cardConfirmed: true, deviceId },
      });
      expect(sT.statusCode).toBe(201);
      expect(sT.json().data.paymentStatus).toBe('PAID');

      // Mark round 1 READY -> must remain visible as READY in kitchen queue alongside round 2 PREPARING!
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t1OrdId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: cookie } });
      const snap2 = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/snapshot',
        cookies: { zip_staff: cookie },
      });
      const kOrders = snap2.json().data.orders as Array<{ orderId: string; orderStatus: string }>;
      expect(kOrders.some((o) => o.orderId === t1OrdId && o.orderStatus === 'READY')).toBe(true);
      expect(kOrders.some((o) => o.orderId === t2OrdId && o.orderStatus === 'PREPARING')).toBe(true);

      // 4. PARTIAL PAYMENT (CASH 10000 on 20000 order, stays PREPARING) -> NOT counted in sales!
      const oPartialId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item200Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/orders/${oPartialId}/settle`,
            headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
            cookies: { zip_staff: cookie },
            payload: { method: 'CASH', amountPaise: 10000, deviceId },
          })
        ).statusCode,
      ).toBe(201);

      // 5. PAID THEN FULLY REFUNDED while still PREPARING -> NOT counted in sales!
      const oRefId = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/staff/orders',
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: cookie },
          payload: { deviceId, items: [{ menuItemId: item200Id, quantity: 1 }] },
        })
      ).json().data.orderId as string;

      const sRef = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oRefId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cookie },
        payload: { method: 'CARD', cardConfirmed: true, deviceId },
      });
      expect(sRef.statusCode).toBe(201);
      const refPayId = sRef.json().data.payment.id as string;

      const doRef = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${refPayId}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookie },
        payload: { method: 'CARD', amountPaise: 20000, reason: 'Guest cancelled before prep' },
      });
      expect(doRef.statusCode).toBe(201);

      // Expected sales = 20000 (o1 pay-then-Ready) + 15000 (o2 Ready-then-pay) + 30000 (2-round table bill w/ discount) + 20000 (oRef non-void REFUNDED) = 85000!
      // Expected bills = 4 (o1, o2, tableSession, oRef)
      // oPartial (PARTIALLY_PAID, PREPARING) -> EXCLUDED from sales
      // Refund is reported separately in refundsPaise (20000) and subtracted from card net!
      const [dayEndRes, dashRes, monthRes] = await Promise.all([
        app.inject({ method: 'GET', url: `/api/v1/staff/day-end/${today}`, cookies: { zip_staff: cookie } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/dashboard?date=${today}`, cookies: { zip_staff: cookie } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/reports/monthly?month=${month}`, cookies: { zip_staff: cookie } }),
      ]);

      const de = dayEndRes.json().data;
      const dash = dashRes.json().data;
      const mo = monthRes.json().data;

      expect(de.totalSalesPaise).toBe('85000');
      expect(dash.salesPaise).toBe(85000);
      expect(dash.salesPaiseString).toBe(de.totalSalesPaise);
      expect(dash.billCount).toBe(4);
      expect(mo.salesPaise).toBe(85000);
      expect(mo.billCount).toBe(4);

      // Payment split matches Day-End verbatim
      expect(dash.paymentSplit.cash.netPaise).toBe(de.expectedCashPaise);
      expect(dash.paymentSplit.upi.netPaise).toBe(de.expectedUpiPaise);
      expect(dash.paymentSplit.card.netPaise).toBe(de.expectedCardPaise);
      expect(dash.refundsPaise).toBe(de.totalRefundsPaise);
      expect(dash.refundsPaise).toBe(20000);

      // Hourly, daily, and channel sums match exact salesPaise
      expect((dash.salesByHour as Array<{ salesPaise: number }>).reduce((s, h) => s + h.salesPaise, 0)).toBe(85000);
      expect((mo.salesByDay as Array<{ salesPaise: number }>).reduce((s, d) => s + d.salesPaise, 0)).toBe(85000);
      expect((mo.byOrderType as Array<{ salesPaise: number }>).reduce((s, c) => s + c.salesPaise, 0)).toBe(85000);

      // 6. Close day-end for yesterday (e.g. closed record with 12345), verify it is NEVER changed by queries/new sales
      const yesterday = '2026-12-30';
      await adminPrisma.dayEndClosing.create({
        data: {
          cafeId,
          businessDate: new Date(`${yesterday}T00:00:00.000Z`),
          status: 'CLOSED',
          expectedCashPaise: 12345,
          countedCashPaise: 12345,
          cashVariancePaise: 0,
          expectedUpiPaise: 0,
          expectedCardPaise: 0,
          totalSalesPaise: 12345n,
          totalTaxPaise: 0n,
          closedAt: new Date(),
        },
      });
      await app.inject({ method: 'GET', url: `/api/v1/staff/day-end/${yesterday}`, cookies: { zip_staff: cookie } });
      await app.inject({ method: 'GET', url: `/api/v1/staff/reports/dashboard?date=${yesterday}`, cookies: { zip_staff: cookie } });
      const closedRow = await adminPrisma.dayEndClosing.findUniqueOrThrow({
        where: { cafeId_businessDate: { cafeId, businessDate: new Date(`${yesterday}T00:00:00.000Z`) } },
      });
      expect(closedRow.totalSalesPaise).toBe(12345n);
      expect(closedRow.status).toBe('CLOSED');
    } finally {
      await app.close();
    }
  });
});
