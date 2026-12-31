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

describe('M7.7 — Manual CARD Payment, Split Pay, Refunds, Receipts, Order Views & Day-End', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeBId: string;
  let deviceAId: string;
  let tableAId: string;
  let tableA2Id: string;
  let item300Id: string;

  const ownerAEmail = `m77-oa-${suffix}@test.local`;
  const ownerBEmail = `m77-ob-${suffix}@test.local`;
  const pass = `M77Pass!${suffix}`;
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
        slug: `m77-a-${suffix}`,
        name: 'M77 Cafe A',
        invoiceCafeCode: 'C7',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: {
        slug: `m77-b-${suffix}`,
        name: 'M77 Cafe B',
        invoiceCafeCode: 'C8',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    await adminPrisma.cafeSettings.createMany({
      data: [
        { cafeId: cafeAId, payAtPickupEnabled: true, taxEnabled: false },
        { cafeId: cafeBId, payAtPickupEnabled: true, taxEnabled: false },
      ],
    });

    const pwHash = await hashPassword(pass);
    const [uOA, uOB] = await Promise.all([
      adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'Owner A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'Owner B', passwordHash: pwHash } }),
    ]);
    createdUserIds.push(uOA.id, uOB.id);

    await adminPrisma.cafeMembership.createMany({
      data: [
        { cafeId: cafeAId, userId: uOA.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeBId, userId: uOB.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    const app = await makeApp();
    try {
      const ownerACookie = await loginStaff(app, ownerAEmail);
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { deviceCode: 'P1', label: 'POS 1', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
      });
      expect(devRes.statusCode).toBe(201);
      deviceAId = devRes.json().data.id as string;

      const tblRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { tableLabel: 'T1', area: 'Main' },
      });
      expect(tblRes.statusCode).toBe(201);
      tableAId = tblRes.json().data.id as string;

      const tbl2Res = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { tableLabel: 'T2', area: 'Main' },
      });
      expect(tbl2Res.statusCode).toBe(201);
      tableA2Id = tbl2Res.json().data.id as string;

      const catRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { name: 'Coffee' },
      });
      expect(catRes.statusCode).toBe(201);
      const catId = catRes.json().data.id as string;

      const itemRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { categoryId: catId, name: 'Latte', basePricePaise: 30000 },
      });
      expect(itemRes.statusCode).toBe(201);
      item300Id = itemRes.json().data.id as string;

      const pubRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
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

  it('requires cardConfirmed on all payment/settle endpoints and rejects any card details', async () => {
    const app = await makeApp();
    try {
      const ownerA = await loginStaff(app, ownerAEmail);

      const ordRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: item300Id, quantity: 1 }] },
      });
      expect(ordRes.statusCode).toBe(201);
      const orderId = ordRes.json().data.orderId as string;

      const tblOrdRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableAId}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: item300Id, quantity: 1 }] },
      });
      expect(tblOrdRes.statusCode).toBe(201);
      const sessionId = tblOrdRes.json().data.tableSessionId as string;

      // Without cardConfirmed -> 400 CARD_CONFIRMATION_REQUIRED on all 4 endpoints
      const s1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', deviceId: deviceAId, expectedTotalPaise: 30000, expectedRemainingPaise: 30000 },
      });
      expect(s1.statusCode).toBe(400);
      expect(s1.json().error.code).toBe('CARD_CONFIRMATION_REQUIRED');

      const s2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', deviceId: deviceAId, expectedTotalPaise: 30000, expectedRemainingPaise: 30000 },
      });
      expect(s2.statusCode).toBe(400);
      expect(s2.json().error.code).toBe('CARD_CONFIRMATION_REQUIRED');

      const p1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', amountPaise: 10000 },
      });
      expect(p1.statusCode).toBe(400);
      expect(p1.json().error.code).toBe('CARD_CONFIRMATION_REQUIRED');

      const p2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', amountPaise: 10000 },
      });
      expect(p2.statusCode).toBe(400);
      expect(p2.json().error.code).toBe('CARD_CONFIRMATION_REQUIRED');

      // Card detail fields strictly rejected (400 VALIDATION_ERROR)
      for (const extra of [
        { cardNumber: '4111111111111111' },
        { last4: '1111' },
        { cvv: '123' },
        { expiry: '12/29' },
        { cardholderName: 'Test User' },
      ]) {
        const bad = await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${orderId}/settle`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: ownerA },
          payload: { method: 'CARD', cardConfirmed: true, deviceId: deviceAId, ...extra },
        });
        expect(bad.statusCode).toBe(400);
        expect(bad.json().error.code).toBe('VALIDATION_ERROR');
      }
    } finally {
      await app.close();
    }
  });

  it('supports CARD full settle (idempotent), split pay (CASH+UPI+CARD), refund, receipts, order views, day-end & cross-cafe isolation', async () => {
    const app = await makeApp();
    try {
      const ownerA = await loginStaff(app, ownerAEmail);
      const ownerB = await loginStaff(app, ownerBEmail);

      // 1. Standalone order paid 100% by CARD (Rs 300.00 = 30000 paise)
      const ord1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: item300Id, quantity: 1 }] },
      });
      expect(ord1.statusCode).toBe(201);
      const order1Id = ord1.json().data.orderId as string;

      const cardSettleKey = randomUUID();
      const set1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${order1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': cardSettleKey },
        cookies: { zip_staff: ownerA },
        payload: {
          method: 'CARD',
          cardConfirmed: true,
          deviceId: deviceAId,
          expectedTotalPaise: 30000,
          expectedRemainingPaise: 30000,
        },
      });
      expect(set1.statusCode).toBe(201);
      expect(set1.json().data.paymentStatus).toBe('PAID');
      expect(set1.json().data.payment.method).toBe('CARD');
      expect(set1.json().data.invoice).not.toBeNull();
      const cardPayment1Id = set1.json().data.payment.id as string;
      const invoice1Num = set1.json().data.invoice.invoiceNumber as string;

      // Idempotent replay returns 200 without duplicate payment or invoice
      const replay = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${order1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': cardSettleKey },
        cookies: { zip_staff: ownerA },
        payload: {
          method: 'CARD',
          cardConfirmed: true,
          deviceId: deviceAId,
          expectedTotalPaise: 30000,
          expectedRemainingPaise: 30000,
        },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json().data.replayed).toBe(true);
      expect(replay.json().data.invoice.invoiceNumber).toBe(invoice1Num);

      // Reusing same key with different method -> 409 IDEMPOTENCY_CONFLICT
      const conflict = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${order1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': cardSettleKey },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CASH', deviceId: deviceAId },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

      // Staff order view shows CARD payment method
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/orders',
        cookies: { zip_staff: ownerA },
      });
      expect(listRes.statusCode).toBe(200);
      const ordView = (listRes.json().data.orders as Array<{ orderId: string; payments: Array<{ method: string; status: string; amountPaise: number }> }>)
        .find((o) => o.orderId === order1Id);
      expect(ordView?.payments).toEqual([{ method: 'CARD', status: 'PAID', amountPaise: 30000 }]);

      // Receipt includes CARD payment
      const recRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${order1Id}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { type: 'RECEIPT', paperWidthMm: 80 },
      });
      expect(recRes.statusCode).toBe(200);
      expect(recRes.json().data.payments).toEqual([{ method: 'CARD', status: 'PAID', amountPaise: 30000 }]);

      // 2. Table session split payment: CASH 10000 + UPI 8000 + CARD 12000 = 30000
      const tblOrd = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA2Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: item300Id, quantity: 1 }] },
      });
      expect(tblOrd.statusCode).toBe(201);
      const sessionId = tblOrd.json().data.tableSessionId as string;

      // Also test overpayment rejected
      const overpay = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', cardConfirmed: true, amountPaise: 30001, deviceId: deviceAId },
      });
      expect(overpay.statusCode).toBe(409);
      expect(overpay.json().error.code).toBe('OVERPAYMENT_NOT_ALLOWED');

      // CASH 10000
      const sp1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CASH', amountPaise: 10000, deviceId: deviceAId, expectedRemainingPaise: 30000 },
      });
      expect(sp1.statusCode).toBe(201);
      expect(sp1.json().data.paymentStatus).toBe('PARTIALLY_PAID');

      // UPI 8000
      const sp2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'UPI', upiConfirmed: true, amountPaise: 8000, deviceId: deviceAId, expectedRemainingPaise: 20000 },
      });
      expect(sp2.statusCode).toBe(201);
      expect(sp2.json().data.paymentStatus).toBe('PARTIALLY_PAID');

      // CARD 12000 -> PAID + 1 consolidated invoice
      const sp3 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', cardConfirmed: true, amountPaise: 12000, deviceId: deviceAId, expectedRemainingPaise: 12000 },
      });
      expect(sp3.statusCode).toBe(201);
      expect(sp3.json().data.paymentStatus).toBe('PAID');
      expect(sp3.json().data.invoice).not.toBeNull();

      // Table session receipt shows all 3 methods
      const tblRec = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { paperWidthMm: 80 },
      });
      expect(tblRec.statusCode).toBe(200);
      expect(tblRec.json().data.payments).toEqual([
        { method: 'CASH', status: 'PAID', amountPaise: 10000 },
        { method: 'UPI', status: 'PAID', amountPaise: 8000 },
        { method: 'CARD', status: 'PAID', amountPaise: 12000 },
      ]);

      // 3. Partial CARD refund (5000 paise) on cardPayment1Id
      const badRef = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${cardPayment1Id}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', amountPaise: 30001, reason: 'Too large' },
      });
      expect(badRef.statusCode).toBe(409);
      expect(badRef.json().error.code).toBe('REFUND_EXCEEDS_PAYMENT');

      const refRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${cardPayment1Id}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { method: 'CARD', amountPaise: 5000, reason: 'Duplicate swipe reversal' },
      });
      expect(refRes.statusCode).toBe(201);
      expect(refRes.json().data.refund.method).toBe('CARD');

      // Cross-cafe isolation: Cafe B cannot refund Cafe A's payment
      const crossRef = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${cardPayment1Id}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { method: 'CARD', amountPaise: 1000, reason: 'Cross cafe try' },
      });
      expect(crossRef.statusCode).toBe(404);

      // 4. Day-end preview & close:
      // Expected cash = 10000 (NEVER includes card!)
      // Expected UPI  = 8000
      // Expected card = 30000 + 12000 - 5000 = 37000
      // Total refunds = 5000
      const today = todayIst();
      const prevA = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/day-end/${today}`,
        cookies: { zip_staff: ownerA },
      });
      expect(prevA.statusCode).toBe(200);
      expect(prevA.json().data.expectedCashPaise).toBe(10000);
      expect(prevA.json().data.expectedUpiPaise).toBe(8000);
      expect(prevA.json().data.expectedCardPaise).toBe(37000);
      expect(prevA.json().data.totalRefundsPaise).toBe(5000);

      // Cafe B sees 0 across the board
      const prevB = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/day-end/${today}`,
        cookies: { zip_staff: ownerB },
      });
      expect(prevB.statusCode).toBe(200);
      expect(prevB.json().data.expectedCashPaise).toBe(0);
      expect(prevB.json().data.expectedUpiPaise).toBe(0);
      expect(prevB.json().data.expectedCardPaise).toBe(0);

      // Close day-end for Cafe A with counted cash 10000 -> variance MUST be 0 (card excluded!)
      const closeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/day-end/${today}/close`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { countedCashPaise: 10000 },
      });
      expect(closeRes.statusCode).toBe(200);
      expect(closeRes.json().data.expectedCashPaise).toBe(10000);
      expect(closeRes.json().data.expectedUpiPaise).toBe(8000);
      expect(closeRes.json().data.expectedCardPaise).toBe(37000);
      expect(closeRes.json().data.cashVariancePaise).toBe(0);

      // Verify persisted column in DB
      const row = await adminPrisma.dayEndClosing.findFirst({ where: { cafeId: cafeAId } });
      expect(row?.expectedCardPaise).toBe(37000);
      expect(row?.expectedCashPaise).toBe(10000);
    } finally {
      await app.close();
    }
  });
});
