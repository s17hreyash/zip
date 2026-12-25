import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { runUnacceptedOrderExpiry } from '../src/modules/orders/orders.service.js';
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

describe('Part A — M4 Review Findings (Regression Suite)', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  const ownerAEmail = `m4f-owner-${suffix}@test.local`;
  const ownerAPass = `OwnerA!${suffix}-pw`;
  const barAEmail = `m4f-bar-${suffix}@test.local`;
  const barAPass = `BarA!${suffix}-pw`;

  let catId: string;
  let itemId: string;
  let draftItemId: string;
  let tableId: string;
  let tableQrToken: string;
  let v1Id: string;

  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];
  const deliveredOtps = new Map<string, string>();

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m4f-a-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: cafeASlug,
        name: 'M4F Cafe A',
        invoiceCafeCode: 'Q1',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    cafeAId = cafeA.id;
    createdCafeIds.push(cafeAId);

    await adminPrisma.cafeSettings.create({
      data: {
        cafeId: cafeAId,
        payAtPickupEnabled: true,
        directDeliveryEnabled: true,
        deliveryFeePaise: 2500,
        deliveryAcceptTimeoutSec: 600,
        taxEnabled: false,
      },
    });

    // Operating hours: every day 09:00 - 21:00 Asia/Kolkata
    await adminPrisma.cafeOperatingHours.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        cafeId: cafeAId,
        dayOfWeek,
        isClosed: false,
        openTimeLocal: new Date('1970-01-01T09:00:00.000Z'),
        closeTimeLocal: new Date('1970-01-01T21:00:00.000Z'),
      })),
    });

    const [pO, pB] = await Promise.all([hashPassword(ownerAPass), hashPassword(barAPass)]);
    const uO = await adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'Owner', passwordHash: pO } });
    const uB = await adminPrisma.user.create({ data: { email: barAEmail, fullName: 'Barista', passwordHash: pB } });
    createdUserIds.push(uO.id, uB.id);

    await adminPrisma.cafeMembership.createMany({
      data: [
        { cafeId: cafeAId, userId: uO.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeAId, userId: uB.id, role: 'BARISTA_STAFF', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);
      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { name: 'Drinks' },
      });
      catId = cat.json().data.id as string;

      const item = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { categoryId: catId, name: 'Cappuccino', basePricePaise: 15000, prepTimeMin: 5 },
      });
      itemId = item.json().data.id as string;

      // Publish v1 (Cappuccino @ 15000)
      const pub1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
      });
      v1Id = pub1.json().data.id as string;

      // Draft item created AFTER publish — must NOT be orderable until published!
      const draft = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { categoryId: catId, name: 'Secret Draft', basePricePaise: 9900 },
      });
      draftItemId = draft.json().data.id as string;

      const tbl = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { tableLabel: 'T-CONC' },
      });
      tableId = tbl.json().data.id as string;
      tableQrToken = tbl.json().data.qrToken as string;
    } finally {
      await app.close();
    }
  });

  afterAll(async () => {
    if (adminPrisma) {
      await adminPrisma.orderStatusEvent.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.preArrivalDetail.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.orderItemModifier.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.orderItem.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.order.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.tableSession.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.cafeTable.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.menuAvailabilityLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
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
      await adminPrisma.cafeOperatingHours.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.cafeSettings.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.staffSession.deleteMany({ where: { userId: { in: createdUserIds } } });
      await adminPrisma.auditLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.cafeMembership.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await adminPrisma.cafe.deleteMany({ where: { id: { in: createdCafeIds } } });
      await adminPrisma.$disconnect();
    }
    if (prisma) {
      await prisma.$disconnect();
    }
  });

  async function makeApp() {
    const whatsapp = new MockWhatsAppAdapter({
      nodeEnv: 'test',
      onOtpDelivered: ({ cafeId, phoneNormalized, otpCode }) => {
        deliveredOtps.set(`${cafeId}:${phoneNormalized}`, otpCode);
      },
    });
    return buildApp({
      logger: createLogger('silent'),
      prisma,
      whatsappAdapter: whatsapp,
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

  async function loginStaff(app: Awaited<ReturnType<typeof makeApp>>, identifier: string, password: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier, password },
    });
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  async function loginCustomer(app: Awaited<ReturnType<typeof makeApp>>, phone: string, displayName: string) {
    await app.inject({
      method: 'POST',
      url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
      headers: { origin: ORIGIN },
      payload: { phone },
    });
    const otp = deliveredOtps.get(`${cafeAId}:${phone}`)!;
    const ver = await app.inject({
      method: 'POST',
      url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
      headers: { origin: ORIGIN },
      payload: { phone, otp, displayName },
    });
    return extractCookie(ver.headers['set-cookie'], 'zip_customer');
  }

  function makePhone(tag: string): string {
    return `+9196${Math.floor(100000 + Math.random() * 899999)}${tag}`;
  }

  it('1. staff responses include tableLabel, deliveryAddress/Landmark, customerName, phone (authorized), and note; public tracking hides phone & address', async () => {
    const app = await makeApp();
    try {
      const phone = makePhone('11');
      const custCookie = await loginCustomer(app, phone, 'Riya Verma');
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);
      const barCookie = await loginStaff(app, barAEmail, barAPass);

      const del = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: {
          channel: 'DELIVERY',
          deliveryAddress: '42 Lake View Road, Bhopal',
          deliveryLandmark: 'Near Big Tree',
          customerNote: 'Ring bell twice',
          items: [{ menuItemId: itemId, quantity: 1 }],
        },
      });
      expect(del.statusCode).toBe(201);
      const orderId = del.json().data.orderId as string;
      const trackingToken = del.json().data.trackingToken as string;

      // Public tracking MUST NOT expose phone or delivery address
      const pubTrack = await app.inject({
        method: 'GET',
        url: `/api/v1/public/orders/${trackingToken}`,
      });
      expect(pubTrack.statusCode).toBe(200);
      expect(pubTrack.body).not.toContain(phone);
      expect(pubTrack.body).not.toContain('42 Lake View Road');
      expect(pubTrack.body).not.toContain('Near Big Tree');

      // Authorized Owner staff view includes ALL operational fields
      const ownerOrder = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/orders/${orderId}`,
        cookies: { zip_staff: ownerCookie },
      });
      expect(ownerOrder.statusCode).toBe(200);
      const od = ownerOrder.json().data;
      expect(od.deliveryAddress).toBe('42 Lake View Road, Bhopal');
      expect(od.deliveryLandmark).toBe('Near Big Tree');
      expect(od.customerName).toBe('Riya Verma');
      expect(od.customerPhone).toBe(phone);
      expect(od.customerNote).toBe('Ring bell twice');

      // Barista without phone permission does NOT receive raw customerPhone (BR-11)
      const barOrder = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/orders/${orderId}`,
        cookies: { zip_staff: barCookie },
      });
      expect(barOrder.statusCode).toBe(200);
      expect(barOrder.json().data.customerPhone).toBeNull();
      expect(barOrder.json().data.deliveryAddress).toBe('42 Lake View Road, Bhopal');

      // Table QR order exposes tableLabel in staff view
      const tblOrd = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: {
          channel: 'TABLE_QR',
          tableQrToken,
          items: [{ menuItemId: itemId, quantity: 1 }],
        },
      });
      const staffTbl = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/orders/${tblOrd.json().data.orderId}`,
        cookies: { zip_staff: ownerCookie },
      });
      expect(staffTbl.json().data.tableLabel).toBe('T-CONC');
    } finally {
      await app.close();
    }
  });

  it('2. orders price from published menu version, reject unpublished items, apply live availability, and return 409 MENU_CHANGED on price drift', async () => {
    const app = await makeApp();
    try {
      const custCookie = await loginCustomer(app, makePhone('22'), 'Menu Tester');
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);

      // Unpublished draft item CANNOT be ordered
      const draftRes = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: draftItemId, quantity: 1 }] },
      });
      expect([404, 422]).toContain(draftRes.statusCode);

      // Edit live price to 19000 WITHOUT publishing -> order MUST still charge published v1 price (15000)!
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/items/${itemId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { basePricePaise: 19000 },
      });
      const ordV1 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: {
          channel: 'TAKEAWAY',
          menuVersionId: v1Id,
          items: [{ menuItemId: itemId, quantity: 1 }],
        },
      });
      expect(ordV1.statusCode).toBe(201);
      expect(ordV1.json().data.totalPaise).toBe(15000);

      // Publish v2 (now 19000). Customer submitting outdated menuVersionId: v1Id gets 409 MENU_CHANGED!
      const pub2 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
      });
      expect(pub2.statusCode).toBe(201);

      const staleRes = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: {
          channel: 'TAKEAWAY',
          menuVersionId: v1Id,
          items: [{ menuItemId: itemId, quantity: 1 }],
        },
      });
      expect(staleRes.statusCode).toBe(409);
      expect(staleRes.json().error.code).toBe('MENU_CHANGED');

      // Live availability override (86'd) still blocks immediately without republishing!
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/items/${itemId}/availability`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { isAvailable: false },
      });
      const oos = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(oos.statusCode).toBe(422);

      // Restore availability
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/items/${itemId}/availability`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { isAvailable: true },
      });
    } finally {
      await app.close();
    }
  });

  it('3. idempotency retry returns a working trackingToken (without storing raw token), and reused key with DIFFERENT order returns 409', async () => {
    const app = await makeApp();
    try {
      const custCookie = await loginCustomer(app, makePhone('33'), 'Retry User');
      const key = randomUUID();

      const first = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': key },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(first.statusCode).toBe(201);
      const token1 = first.json().data.trackingToken as string;
      expect(typeof token1).toBe('string');

      // DB must NEVER store the raw tracking token
      const dbOrder = await adminPrisma.order.findUniqueOrThrow({
        where: { id: first.json().data.orderId },
      });
      expect(dbOrder.trackingTokenHash).not.toBe(token1);

      // Exact retry returns working trackingToken
      const retry = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': key },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(retry.statusCode).toBe(200);
      expect(retry.json().data.replayed).toBe(true);
      const token2 = retry.json().data.trackingToken as string;
      expect(typeof token2).toBe('string');

      const trackCheck = await app.inject({
        method: 'GET',
        url: `/api/v1/public/orders/${token2}`,
      });
      expect(trackCheck.statusCode).toBe(200);

      // Reused key with a DIFFERENT order (quantity 2 instead of 1) MUST return 409!
      const diff = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': key },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: itemId, quantity: 2 }] },
      });
      expect(diff.statusCode).toBe(409);
      expect(diff.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    } finally {
      await app.close();
    }
  });

  it('4. simultaneous first orders at one table BOTH succeed in the SAME table_session', async () => {
    const app = await makeApp();
    try {
      // Ensure NO open session on tableId first
      await adminPrisma.tableSession.updateMany({
        where: { cafeId: cafeAId, tableId, closedAt: null },
        data: { closedAt: new Date(), closedReason: 'STAFF_CLOSED' },
      });

      const cust1 = await loginCustomer(app, makePhone('41'), 'T Guest 1');
      const cust2 = await loginCustomer(app, makePhone('42'), 'T Guest 2');

      const [r1, r2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/orders`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_customer: cust1 },
          payload: { channel: 'TABLE_QR', tableQrToken, items: [{ menuItemId: itemId, quantity: 1 }] },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/orders`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_customer: cust2 },
          payload: { channel: 'TABLE_QR', tableQrToken, items: [{ menuItemId: itemId, quantity: 1 }] },
        }),
      ]);
      expect(r1.statusCode).toBe(201);
      expect(r2.statusCode).toBe(201);

      const db1 = await adminPrisma.order.findUniqueOrThrow({ where: { id: r1.json().data.orderId } });
      const db2 = await adminPrisma.order.findUniqueOrThrow({ where: { id: r2.json().data.orderId } });
      expect(db1.tableSessionId).not.toBeNull();
      expect(db1.tableSessionId).toBe(db2.tableSessionId);
    } finally {
      await app.close();
    }
  });

  it('5. rejects pre-arrival times in the past, more than 24h ahead, or outside opening hours', async () => {
    const app = await makeApp();
    try {
      const custCookie = await loginCustomer(app, makePhone('55'), 'Arrival Tester');

      const past = new Date(Date.now() - 10 * 60_000).toISOString();
      const tooFar = new Date(Date.now() + 26 * 60 * 60_000).toISOString();

      // Build a timestamp at 03:00 IST (outside 09:00–21:00 IST) within the next 24h
      const now = new Date();
      const istTomorrow = new Date(now.getTime() + 18 * 60 * 60_000);
      const dateStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(istTomorrow);
      const outsideHours = new Date(`${dateStr}T03:00:00+05:30`);
      if (outsideHours <= now) outsideHours.setDate(outsideHours.getDate() + 1);

      for (const badTime of [past, tooFar, outsideHours.toISOString()]) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/orders`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_customer: custCookie },
          payload: {
            channel: 'PRE_ARRIVAL',
            arrivalWindowStart: badTime,
            items: [{ menuItemId: itemId, quantity: 1 }],
          },
        });
        expect(res.statusCode).toBe(400);
      }
    } finally {
      await app.close();
    }
  });

  it('6. unaccepted PENDING_ACCEPTANCE orders expire after deliveryAcceptTimeoutSec', async () => {
    const app = await makeApp();
    try {
      const custCookie = await loginCustomer(app, makePhone('66'), 'Del Timeout');
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);

      const del = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: {
          channel: 'DELIVERY',
          deliveryAddress: '99 Timeout Street, Bhopal',
          items: [{ menuItemId: itemId, quantity: 1 }],
        },
      });
      const orderId = del.json().data.orderId as string;

      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
      });

      // Push confirmedAt 11 minutes ago (> 600s default deliveryAcceptTimeoutSec)
      await adminPrisma.order.update({
        where: { id: orderId },
        data: { confirmedAt: new Date(Date.now() - 11 * 60_000) },
      });

      const expired = await runUnacceptedOrderExpiry(prisma, new Date());
      expect(expired).toBeGreaterThanOrEqual(1);

      const dbOrder = await adminPrisma.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(dbOrder.orderStatus).toBe('EXPIRED');
      expect(dbOrder.paymentStatus).toBe('VOIDED');
    } finally {
      await app.close();
    }
  });
});
