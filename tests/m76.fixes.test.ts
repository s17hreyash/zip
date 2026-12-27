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

describe('M7.6 Review Findings — Regression Suite', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let deviceAId: string;
  let tableA1Id: string;
  let tableA1Qr: string;
  let tableA2Id: string;
  let tableA3Id: string;
  let tableA3Qr: string;
  let item1Id: string;
  let item2Id: string;

  const ownerAEmail = `m76f-oa-${suffix}@test.local`;
  const ownerBEmail = `m76f-ob-${suffix}@test.local`;
  const pass = `M76F!${suffix}`;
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

  async function loginCustomer(app: Awaited<ReturnType<typeof makeApp>>) {
    const phone = `+9192${Math.floor(10000000 + Math.random() * 89999999)}`;
    await app.inject({
      method: 'POST',
      url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
      headers: { origin: ORIGIN },
      payload: { phone },
    });
    const otp = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/dev/last-otp?cafeSlug=${cafeASlug}&phone=${encodeURIComponent(phone)}`,
      })
    ).json().data.otpCode as string;
    const ver = await app.inject({
      method: 'POST',
      url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
      headers: { origin: ORIGIN },
      payload: { phone, otp, displayName: 'QR Guest' },
    });
    return extractCookie(ver.headers['set-cookie'], 'zip_customer');
  }

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m76f-a-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: cafeASlug,
        name: 'M76F Cafe A',
        invoiceCafeCode: 'V1',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: {
        slug: `m76f-b-${suffix}`,
        name: 'M76F Cafe B',
        invoiceCafeCode: 'V2',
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
      adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'OA', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'OB', passwordHash: pwHash } }),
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
      const cA = await loginStaff(app, ownerAEmail);
      const dev = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { deviceCode: 'P1', label: 'POS 1', deviceType: 'SHARED_POS_KITCHEN', osPlatform: 'windows' },
      });
      deviceAId = dev.json().data.id as string;

      const t1 = await app.inject({ method: 'POST', url: '/api/v1/staff/tables', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { tableLabel: 'T1', area: 'Main' } });
      const t2 = await app.inject({ method: 'POST', url: '/api/v1/staff/tables', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { tableLabel: 'T2', area: 'Main' } });
      const t3 = await app.inject({ method: 'POST', url: '/api/v1/staff/tables', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { tableLabel: 'T3', area: 'Patio' } });
      tableA1Id = t1.json().data.id as string;
      tableA1Qr = t1.json().data.qrToken as string;
      tableA2Id = t2.json().data.id as string;
      tableA3Id = t3.json().data.id as string;
      tableA3Qr = t3.json().data.qrToken as string;

      const cat = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/categories', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { name: 'Drinks' } });
      const it1 = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/items', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { categoryId: cat.json().data.id, name: 'Espresso', basePricePaise: 12000, prepTimeMin: 2 } });
      const it2 = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/items', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { categoryId: cat.json().data.id, name: 'Mocha', basePricePaise: 18000, prepTimeMin: 3 } });
      item1Id = it1.json().data.id as string;
      item2Id = it2.json().data.id as string;
      await app.inject({ method: 'POST', url: '/api/v1/staff/menu/publish', headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
    } finally {
      await app.close();
    }
  });

  afterAll(async () => {
    await adminPrisma.auditLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.payment.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.invoice.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.invoiceSeries.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.orderStatusEvent.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.orderItemModifier.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.orderItem.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.order.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.tableSession.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.cafeTable.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.menuItemModifierGroup.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.modifierOption.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.modifierGroup.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.menuItem.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.menuCategory.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.menuVersion.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.device.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.consentLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.customerSession.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.whatsappOtpChallenge.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.customer.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.cafeSettings.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.staffSession.deleteMany({ where: { userId: { in: createdUserIds } } });
    await adminPrisma.cafeMembership.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await adminPrisma.cafe.deleteMany({ where: { id: { in: createdCafeIds } } });
    await Promise.all([adminPrisma.$disconnect(), prisma.$disconnect()]);
  });

  it('1. kitchen snapshot, customer tracking, staff orders, and table sessions all expose active quantity and mark fully removed items CANCELLED', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);
      const cust = await loginCustomer(app);

      // Customer QR order on T1: 3 Espressos + 1 Mocha
      const placed = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: {
          channel: 'TABLE_QR',
          tableQrToken: tableA1Qr,
          items: [
            { menuItemId: item1Id, quantity: 3 },
            { menuItemId: item2Id, quantity: 1 },
          ],
        },
      });
      expect(placed.statusCode).toBe(201);
      const orderId = placed.json().data.orderId as string;
      const trackingToken = placed.json().data.trackingToken as string;
      const espressoLineId = (placed.json().data.items as Array<{ id: string; name: string }>).find((i) => i.name === 'Espresso')!.id;
      const mochaLineId = (placed.json().data.items as Array<{ id: string; name: string }>).find((i) => i.name === 'Mocha')!.id;

      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${orderId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${orderId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });

      // Reduce Espresso 3 -> 1 (removed 2), and fully remove Mocha 1 -> 0 (CANCELLED)
      expect(
        (await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${orderId}/items/${espressoLineId}/adjust`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: cA },
          payload: { reduceByQuantity: 2, reason: 'Guest reduced' },
        })).statusCode,
      ).toBe(200);
      expect(
        (await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${orderId}/items/${mochaLineId}/adjust`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: cA },
          payload: { reduceByQuantity: 1, reason: 'Out of chocolate' },
        })).statusCode,
      ).toBe(200);

      // Kitchen snapshot shows active quantity + isCancelled flag
      const snap = await app.inject({ method: 'GET', url: '/api/v1/staff/kitchen/snapshot', cookies: { zip_staff: cA } });
      const kOrder = (snap.json().data.orders as Array<{ orderId: string; items: Array<Record<string, unknown>> }>).find((o) => o.orderId === orderId)!;
      const kEsp = kOrder.items.find((i) => i.id === espressoLineId)!;
      const kMoc = kOrder.items.find((i) => i.id === mochaLineId)!;
      expect(kEsp.quantity).toBe(1);
      expect(kEsp.activeQuantity).toBe(1);
      expect(kEsp.removedQuantity).toBe(2);
      expect(kEsp.isCancelled).toBe(false);
      expect(kMoc.quantity).toBe(0);
      expect(kMoc.activeQuantity).toBe(0);
      expect(kMoc.removedQuantity).toBe(1);
      expect(kMoc.isCancelled).toBe(true);

      // Public customer tracking shows active quantity
      const track = await app.inject({ method: 'GET', url: `/api/v1/public/orders/${trackingToken}` });
      const tEsp = (track.json().data.items as Array<Record<string, unknown>>).find((i) => i.id === espressoLineId)!;
      const tMoc = (track.json().data.items as Array<Record<string, unknown>>).find((i) => i.id === mochaLineId)!;
      expect(tEsp.quantity).toBe(1);
      expect(tEsp.activeQuantity).toBe(1);
      expect(tEsp.removedQuantity).toBe(2);
      expect(tMoc.quantity).toBe(0);
      expect(tMoc.activeQuantity).toBe(0);

      // Staff order view shows active quantity
      const staffOrd = await app.inject({ method: 'GET', url: `/api/v1/staff/orders/${orderId}`, cookies: { zip_staff: cA } });
      const sEsp = (staffOrd.json().data.items as Array<Record<string, unknown>>).find((i) => i.id === espressoLineId)!;
      expect(sEsp.quantity).toBe(1);
      expect(sEsp.originalQuantity).toBe(3);

      // Table session view shows active quantity
      const sessions = await app.inject({ method: 'GET', url: '/api/v1/staff/table-sessions', cookies: { zip_staff: cA } });
      const s1 = (sessions.json().data.sessions as Array<{ tableId: string; orders: Array<{ items: Array<Record<string, unknown>> }> }>).find((s) => s.tableId === tableA1Id)!;
      const tsEsp = s1.orders[0]!.items.find((i) => i.id === espressoLineId)!;
      expect(tsEsp.quantity).toBe(1);
      expect(tsEsp.originalQuantity).toBe(3);

      expect(tableA1Id).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('2. reprint-last-kot reprints ONLY the last printed KOT batch marked DUPLICATE with audit log, without touching unprinted items', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);
      const cB = await loginStaff(app, ownerBEmail);

      // Open T2 with round 1: Espresso x1
      const r1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA2Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: item1Id, quantity: 1 }] },
      });
      const sessionId = r1.json().data.tableSessionId as string;

      // Before any KOT printed -> 409 NO_PRINTED_KOT_TO_REPRINT
      const noneYet = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/reprint-last-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(noneYet.statusCode).toBe(409);
      expect(noneYet.json().error.code).toBe('NO_PRINTED_KOT_TO_REPRINT');

      // Print KOT for round 1
      const kot1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(kot1.statusCode).toBe(200);
      expect(kot1.json().data.isDuplicate).toBe(false);

      // Add round 2 (Mocha x2) — NOT printed yet!
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA2Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: item2Id, quantity: 2 }] },
      });

      // Reprint last KOT -> returns ONLY round 1 (Espresso x1), marked DUPLICATE, audit logged!
      const reprint = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/reprint-last-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(reprint.statusCode).toBe(200);
      expect(reprint.json().data.isDuplicate).toBe(true);
      expect(reprint.json().data.items).toHaveLength(1);
      expect(reprint.json().data.items[0].name).toBe('Espresso');
      expect(reprint.json().data.items[0].quantity).toBe(1);

      const audit = await adminPrisma.auditLog.findFirst({
        where: { cafeId: cafeAId, entityType: 'table_session', entityId: sessionId, action: 'print.kot_reprinted' },
      });
      expect(audit).toBeTruthy();

      // Round 2 (Mocha) must STILL be unprinted so Print New KOT works for Mocha!
      const kot2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(kot2.statusCode).toBe(200);
      expect(kot2.json().data.items).toHaveLength(1);
      expect(kot2.json().data.items[0].name).toBe('Mocha');

      // Cross-cafe reprint blocked with 404
      const cross = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/reprint-last-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cB },
        payload: { paperWidthMm: 80 },
      });
      expect(cross.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('3. clears billPrintedAt when a customer QR order joins an open table bill', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);
      const cust = await loginCustomer(app);

      // Staff opens T3 with Espresso x1
      const r1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA3Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: item1Id, quantity: 1 }] },
      });
      const sessionId = r1.json().data.tableSessionId as string;

      // Print bill -> table state becomes BILL_PRINTED and billPrintedAt is set
      const bill = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(bill.statusCode).toBe(200);

      const beforeSess = await adminPrisma.tableSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(beforeSess.billPrintedAt).not.toBeNull();

      // Customer scans QR on T3 and places another order on the SAME running bill
      const qrOrd = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: {
          channel: 'TABLE_QR',
          tableQrToken: tableA3Qr,
          items: [{ menuItemId: item2Id, quantity: 1 }],
        },
      });
      expect(qrOrd.statusCode).toBe(201);

      // billPrintedAt MUST be cleared so staff cannot settle thinking the old pre-bill is current!
      const afterSess = await adminPrisma.tableSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(afterSess.billPrintedAt).toBeNull();

      const ov = await app.inject({ method: 'GET', url: '/api/v1/staff/tables/overview', cookies: { zip_staff: cA } });
      const t3 = (ov.json().data.tables as Array<{ id: string; state: string }>).find((t) => t.id === tableA3Id)!;
      expect(t3.state).toBe('RUNNING');
    } finally {
      await app.close();
    }
  });
});
