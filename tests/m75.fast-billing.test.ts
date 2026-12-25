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

describe('M7.5 — Fast Counter Billing, One-Tap Settle, Reprint Audit & Table Grid Overview', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let deviceAId: string;
  let table1Qr: string;
  let table2Qr: string;
  let table3Id: string;
  let itemId: string;
  let modOptionId: string;

  const ownerAEmail = `m75-oa-${suffix}@test.local`;
  const ownerBEmail = `m75-ob-${suffix}@test.local`;
  const pass = `M75Pass!${suffix}`;
  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m75-a-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: { slug: cafeASlug, name: 'M75 Cafe A', invoiceCafeCode: 'Q1', timezone: 'Asia/Kolkata', onlineStatus: 'ONLINE' },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: { slug: `m75-b-${suffix}`, name: 'M75 Cafe B', invoiceCafeCode: 'Q2', timezone: 'Asia/Kolkata', onlineStatus: 'ONLINE' },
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

      const t1 = await app.inject({ method: 'POST', url: '/api/v1/staff/tables', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { tableLabel: 'T1' } });
      const t2 = await app.inject({ method: 'POST', url: '/api/v1/staff/tables', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { tableLabel: 'T2' } });
      const t3 = await app.inject({ method: 'POST', url: '/api/v1/staff/tables', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { tableLabel: 'T3' } });
      table1Qr = t1.json().data.qrToken as string;
      table2Qr = t2.json().data.qrToken as string;
      table3Id = t3.json().data.id as string;

      const cat = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/categories', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { name: 'Drinks' } });
      const grp = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/modifier-groups', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { name: 'Milk', minSelect: 0, maxSelect: 1 } });
      const opt = await app.inject({ method: 'POST', url: `/api/v1/staff/menu/modifier-groups/${grp.json().data.id}/options`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { name: 'Oat Milk', priceDeltaPaise: 5000 } });
      modOptionId = opt.json().data.id as string;

      const it = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { categoryId: cat.json().data.id, name: 'Iced Latte', basePricePaise: 20000, prepTimeMin: 3, modifierGroupIds: [grp.json().data.id] },
      });
      itemId = it.json().data.id as string;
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
    await adminPrisma.preArrivalDetail.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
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

  async function makeApp() {
    return buildApp({
      logger: createLogger('silent'),
      prisma,
      nodeEnv: 'development',
      whatsappAdapter: new MockWhatsAppAdapter({ nodeEnv: 'development' }),
      customerAuthConfig: { otpTtlMin: 5, customerSessionTtlHours: 168, consentNoticeVersion: '2026-12-v1' },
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
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  async function loginCustomer(app: Awaited<ReturnType<typeof makeApp>>) {
    const phone = `+9191${Math.floor(10000000 + Math.random() * 89999999)}`;
    await app.inject({ method: 'POST', url: `/api/v1/public/${cafeASlug}/auth/otp/request`, headers: { origin: ORIGIN }, payload: { phone } });
    const otp = (await app.inject({ method: 'GET', url: `/api/v1/dev/last-otp?cafeSlug=${cafeASlug}&phone=${encodeURIComponent(phone)}` })).json().data.otpCode as string;
    const ver = await app.inject({ method: 'POST', url: `/api/v1/public/${cafeASlug}/auth/otp/verify`, headers: { origin: ORIGIN }, payload: { phone, otp, displayName: 'Table Guest' } });
    return extractCookie(ver.headers['set-cookie'], 'zip_customer');
  }

  it('1. one-tap settle pays + invoices; stays PREPARING if not ready, completes ONLY if already READY; double-tap never duplicates; UPI requires confirmation', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);

      // Order 1: multi-item cart with modifier (Iced Latte x2 + Oat Milk = 50000 paise)
      const o1Res = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: {
          deviceId: deviceAId,
          customerNote: '<script>alert("xss")</script>',
          items: [{ menuItemId: itemId, quantity: 2, modifierOptionIds: [modOptionId] }],
        },
      });
      expect(o1Res.statusCode).toBe(201);
      expect(o1Res.json().data.totalPaise).toBe(50000);
      const o1Id = o1Res.json().data.orderId as string;

      // UPI without confirmation MUST fail 400!
      const badUpi = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { method: 'UPI', deviceId: deviceAId },
      });
      expect(badUpi.statusCode).toBe(400);
      expect(badUpi.json().error.code).toBe('UPI_CONFIRMATION_REQUIRED');

      // Double-tap Cash with SAME Idempotency-Key while order is PREPARING -> 1 payment, 1 invoice, order stays PREPARING!
      const tapKey = randomUUID();
      const [s1, s2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${o1Id}/settle`,
          headers: { origin: ORIGIN, 'idempotency-key': tapKey },
          cookies: { zip_staff: cA },
          payload: { method: 'CASH', deviceId: deviceAId },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${o1Id}/settle`,
          headers: { origin: ORIGIN, 'idempotency-key': tapKey },
          cookies: { zip_staff: cA },
          payload: { method: 'CASH', deviceId: deviceAId },
        }),
      ]);
      expect([s1.statusCode, s2.statusCode].sort()).toEqual([200, 201]);
      expect(s1.json().data.paymentStatus).toBe('PAID');
      expect(s1.json().data.orderStatus).toBe('PREPARING');
      expect(s1.json().data.completed).toBe(false);
      expect(s1.json().data.invoice.invoiceNumber).toBe(s2.json().data.invoice.invoiceNumber);

      expect(await adminPrisma.payment.count({ where: { cafeId: cafeAId, orderId: o1Id } })).toBe(1);
      expect(await adminPrisma.invoice.count({ where: { cafeId: cafeAId, orderId: o1Id } })).toBe(1);

      // Different key after already settled -> 409 ALREADY_SETTLED (never double-charge!)
      const dupKey = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { method: 'CASH', deviceId: deviceAId },
      });
      expect(dupKey.statusCode).toBe(409);

      // Order 2: READY order + confirmed UPI split settle -> partial stays READY, final completes to COMPLETED!
      const o2Res = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      const o2Id = o2Res.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });

      const split1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o2Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { method: 'CASH', amountPaise: 10000, deviceId: deviceAId },
      });
      expect(split1.statusCode).toBe(201);
      expect(split1.json().data.paymentStatus).toBe('PARTIALLY_PAID');
      expect(split1.json().data.orderStatus).toBe('READY');
      expect(split1.json().data.invoice).toBeNull();

      const split2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o2Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { method: 'UPI', upiConfirmed: true, upiReference: 'UTR5566', deviceId: deviceAId },
      });
      expect(split2.statusCode).toBe(201);
      expect(split2.json().data.paymentStatus).toBe('PAID');
      expect(split2.json().data.orderStatus).toBe('COMPLETED');
      expect(split2.json().data.completed).toBe(true);
      expect(split2.json().data.invoice.invoiceNumber).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('2. print endpoint stamps TEST BILL until tax confirmed, marks reprints DUPLICATE, and writes audit logs', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);
      const ord = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: deviceAId, customerNote: '<img src=x onerror=alert(1)>', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      const oId = ord.json().data.orderId as string;

      // 1st Receipt print -> NOT duplicate, prints TEST BILL notice
      const p1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { type: 'RECEIPT', paperWidthMm: 58 },
      });
      expect(p1.statusCode).toBe(200);
      expect(p1.json().data.isDuplicate).toBe(false);
      expect(p1.json().data.billNotice).toBe('TEST BILL - NOT A TAX INVOICE');
      expect(p1.json().data.paperWidthMm).toBe(58);

      // 2nd Receipt print -> MUST be DUPLICATE and audit logged!
      const p2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { type: 'RECEIPT', paperWidthMm: 80 },
      });
      expect(p2.statusCode).toBe(200);
      expect(p2.json().data.isDuplicate).toBe(true);
      expect(p2.json().data.paperWidthMm).toBe(80);

      const reprintLog = await adminPrisma.auditLog.findFirst({
        where: { cafeId: cafeAId, entityId: oId, action: 'print.receipt_reprinted' },
      });
      expect(reprintLog).toBeTruthy();

      // KOT 1st print -> NOT duplicate; 2nd -> DUPLICATE
      const k1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { type: 'KOT', paperWidthMm: 80 },
      });
      const k2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { type: 'KOT', paperWidthMm: 80 },
      });
      expect(k1.json().data.isDuplicate).toBe(false);
      expect(k2.json().data.isDuplicate).toBe(true);
      expect(await adminPrisma.auditLog.findFirst({ where: { cafeId: cafeAId, entityId: oId, action: 'print.kot_reprinted' } })).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('3. table grid overview shows FREE, RUNNING, and UNPAID; table session settle completes only READY orders; cross-cafe 404 enforced', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);
      const cB = await loginStaff(app, ownerBEmail);
      const cust = await loginCustomer(app);

      // T1: RUNNING (1 PREPARING order + 1 READY order in same session!)
      const t1a = await app.inject({ method: 'POST', url: `/api/v1/public/${cafeASlug}/orders`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_customer: cust }, payload: { channel: 'TABLE_QR', tableQrToken: table1Qr, items: [{ menuItemId: itemId, quantity: 1 }] } });
      const t1b = await app.inject({ method: 'POST', url: `/api/v1/public/${cafeASlug}/orders`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_customer: cust }, payload: { channel: 'TABLE_QR', tableQrToken: table1Qr, items: [{ menuItemId: itemId, quantity: 1 }] } });
      const o1aId = t1a.json().data.orderId as string;
      const o1bId = t1b.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1aId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1aId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1aId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1bId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1bId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      const sess1Id = (await adminPrisma.order.findUniqueOrThrow({ where: { id: o1aId } })).tableSessionId!;

      // T2: UNPAID (COMPLETED but UNPAID!)
      const t2 = await app.inject({ method: 'POST', url: `/api/v1/public/${cafeASlug}/orders`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_customer: cust }, payload: { channel: 'TABLE_QR', tableQrToken: table2Qr, items: [{ menuItemId: itemId, quantity: 1 }] } });
      const o2Id = t2.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/complete`, headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });

      // T3: FREE
      const overview = await app.inject({ method: 'GET', url: '/api/v1/staff/tables/overview', cookies: { zip_staff: cA } });
      expect(overview.statusCode).toBe(200);
      const byLabel = new Map<string, { state: string }>(
        (overview.json().data.tables as Array<{ tableLabel: string; state: string }>).map((t) => [t.tableLabel, t]),
      );
      expect(byLabel.get('T1')?.state).toBe('RUNNING');
      expect(byLabel.get('T2')?.state).toBe('UNPAID');
      expect(byLabel.get('T3')?.state).toBe('FREE');
      expect(table3Id).toBeTruthy();

      // One-tap settle T1 session: issues 1 consolidated invoice, completes READY o1a, leaves PREPARING o1b in kitchen!
      const sT1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sess1Id}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { method: 'CASH', deviceId: deviceAId },
      });
      expect(sT1.statusCode).toBe(201);
      expect(sT1.json().data.paymentStatus).toBe('PAID');
      expect(sT1.json().data.invoice.totalPaise).toBe(40000);
      expect((await adminPrisma.order.findUniqueOrThrow({ where: { id: o1aId } })).orderStatus).toBe('COMPLETED');
      expect((await adminPrisma.order.findUniqueOrThrow({ where: { id: o1bId } })).orderStatus).toBe('PREPARING');

      // Cafe B cross-cafe isolation -> 404 on every new M7.5 endpoint!
      expect((await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1aId}/settle`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_staff: cB }, payload: { method: 'CASH' } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1aId}/print`, headers: { origin: ORIGIN }, cookies: { zip_staff: cB }, payload: { type: 'RECEIPT', paperWidthMm: 58 } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/v1/staff/table-sessions/${sess1Id}/settle`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_staff: cB }, payload: { method: 'CASH' } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/v1/staff/table-sessions/${sess1Id}/print`, headers: { origin: ORIGIN }, cookies: { zip_staff: cB }, payload: { paperWidthMm: 80 } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/api/v1/staff/tables/overview', cookies: { zip_staff: cB } })).json().data.tables).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
