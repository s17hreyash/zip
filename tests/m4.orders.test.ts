import { randomUUID } from 'node:crypto';
import type { OrderStatus, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  ALLOWED_ORDER_TRANSITIONS,
  assertTransitionAllowed,
} from '../src/modules/orders/order-state-machine.js';
import {
  runOrderAckExpiry,
  runTableSessionAutoClose,
} from '../src/modules/orders/orders.service.js';
import { computeOrderPricing } from '../src/modules/orders/pricing.js';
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

describe('M4 — Orders, Pricing, Idempotency, State Machine, 60s ACK & Table Sessions', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let cafeBSlug: string;

  const ownerAEmail = `m4-owner-a-${suffix}@test.local`;
  const ownerAPass = `OwnerA!${suffix}-pw`;
  const mgrAEmail = `m4-mgr-a-${suffix}@test.local`;
  const mgrAPass = `MgrA!${suffix}-pw`;
  const barAEmail = `m4-bar-a-${suffix}@test.local`;
  const barAPass = `BarA!${suffix}-pw`;
  const ownerBEmail = `m4-owner-b-${suffix}@test.local`;
  const ownerBPass = `OwnerB!${suffix}-pw`;

  let catAId: string;
  let latteId: string;
  let oatMilkOptId: string;
  let tableAId: string;
  let tableAQrToken: string;

  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];
  const deliveredOtps = new Map<string, string>();

  beforeAll(async () => {
    if (!testDbUrl || !testAdminDbUrl) {
      throw new Error('TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL must be set.');
    }
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m4-a-${suffix}`;
    cafeBSlug = `m4-b-${suffix}`;

    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: cafeASlug,
        name: 'M4 Cafe A',
        invoiceCafeCode: 'M1',
        onlineStatus: 'ONLINE',
      },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: {
        slug: cafeBSlug,
        name: 'M4 Cafe B',
        invoiceCafeCode: 'M2',
        onlineStatus: 'ONLINE',
      },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    await adminPrisma.cafeSettings.create({
      data: {
        cafeId: cafeAId,
        payAtPickupEnabled: true,
        directDeliveryEnabled: true,
        deliveryFeePaise: 3000, // ₹30
        taxEnabled: true,
        taxPricingMode: 'EXCLUSIVE',
        defaultGstBps: 500, // 5%
        suspiciousOrderValuePaise: 200000,
        suspiciousUnpaidOrderLimit: 5,
      },
    });
    await adminPrisma.cafeSettings.create({
      data: {
        cafeId: cafeBId,
        payAtPickupEnabled: true,
      },
    });

    const [pOA, pMA, pBA, pOB] = await Promise.all([
      hashPassword(ownerAPass),
      hashPassword(mgrAPass),
      hashPassword(barAPass),
      hashPassword(ownerBPass),
    ]);
    const uOA = await adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'OA', passwordHash: pOA } });
    const uMA = await adminPrisma.user.create({ data: { email: mgrAEmail, fullName: 'MA', passwordHash: pMA } });
    const uBA = await adminPrisma.user.create({ data: { email: barAEmail, fullName: 'BA', passwordHash: pBA } });
    const uOB = await adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'OB', passwordHash: pOB } });
    createdUserIds.push(uOA.id, uMA.id, uBA.id, uOB.id);

    await adminPrisma.cafeMembership.createMany({
      data: [
        { cafeId: cafeAId, userId: uOA.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeAId, userId: uMA.id, role: 'MANAGER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeAId, userId: uBA.id, role: 'BARISTA_STAFF', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeBId, userId: uOB.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    // Seed Cafe A menu + modifier + table via API
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);
      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { name: 'Coffee' },
      });
      catAId = cat.json().data.id as string;

      const grp = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/modifier-groups',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: {
          name: 'Milk',
          minSelect: 0,
          maxSelect: 1,
          options: [{ name: 'Oat Milk', priceDeltaPaise: 4000 }],
        },
      });
      const grpId = grp.json().data.id as string;
      oatMilkOptId = grp.json().data.options[0].id as string;

      const item = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: {
          categoryId: catAId,
          name: 'Latte',
          basePricePaise: 18000, // ₹180
          prepTimeMin: 6,
          modifierGroupIds: [grpId],
        },
      });
      latteId = item.json().data.id as string;

      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
      });

      const tbl = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { tableLabel: 'T1' },
      });
      tableAId = tbl.json().data.id as string;
      tableAQrToken = tbl.json().data.qrToken as string;

      // Register a physical POS device for staff counter orders (virtual WB is disallowed for staff)
      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceCode: 'P1', label: 'Counter 1', deviceType: 'SHARED_POS_KITCHEN', osPlatform: 'windows' },
      });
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

  async function loginStaff(
    app: Awaited<ReturnType<typeof makeApp>>,
    identifier: string,
    password: string,
  ) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier, password },
    });
    expect(res.statusCode).toBe(200);
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  async function loginCustomer(
    app: Awaited<ReturnType<typeof makeApp>>,
    cafeSlug: string,
    cafeId: string,
    phone: string,
  ) {
    const reqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/public/${cafeSlug}/auth/otp/request`,
      headers: { origin: ORIGIN },
      payload: { phone },
    });
    expect(reqRes.statusCode).toBe(200);
    const otp = deliveredOtps.get(`${cafeId}:${phone}`)!;
    const verRes = await app.inject({
      method: 'POST',
      url: `/api/v1/public/${cafeSlug}/auth/otp/verify`,
      headers: { origin: ORIGIN },
      payload: { phone, otp },
    });
    expect(verRes.statusCode).toBe(200);
    return {
      cookie: extractCookie(verRes.headers['set-cookie'], 'zip_customer'),
      customerId: verRes.json().data.customer.id as string,
    };
  }

  function makePhone(tag: string): string {
    return `+9197${Math.floor(100000 + Math.random() * 899999)}${tag}`;
  }

  it('unit: state machine allows only valid transitions (NO QUEUED) and enforces delivery rules', () => {
    const allStatuses = Object.keys(ALLOWED_ORDER_TRANSITIONS) as OrderStatus[];
    expect(allStatuses).not.toContain('QUEUED');

    for (const from of allStatuses) {
      for (const to of allStatuses) {
        const expectedAllowed = ALLOWED_ORDER_TRANSITIONS[from].has(to);
        if (expectedAllowed) {
          if (from === 'READY' && to === 'OUT_FOR_DELIVERY') {
            expect(() => assertTransitionAllowed(from, to, 'DELIVERY')).not.toThrow();
            expect(() => assertTransitionAllowed(from, to, 'TAKEAWAY')).toThrow();
          } else if (from === 'READY' && to === 'COMPLETED') {
            expect(() => assertTransitionAllowed(from, to, 'TAKEAWAY')).not.toThrow();
            expect(() => assertTransitionAllowed(from, to, 'DELIVERY')).toThrow();
          } else {
            expect(() => assertTransitionAllowed(from, to, 'TAKEAWAY')).not.toThrow();
          }
        } else {
          expect(() => assertTransitionAllowed(from, to, 'TAKEAWAY')).toThrow();
          expect(() => assertTransitionAllowed(from, to, 'DELIVERY')).toThrow();
        }
      }
    }
  });

  it('unit: server pricing computes integer paise accurately for EXCLUSIVE and INCLUSIVE GST', () => {
    const menuMap = new Map([
      [
        'item-1',
        {
          id: 'item-1',
          name: 'Coffee',
          basePricePaise: 20000, // ₹200
          gstRateBps: null,
          hsnSacCode: null,
          prepTimeMin: 5,
          isAvailable: true,
          isArchived: false,
          attachedGroups: [],
          availableOptions: [],
        },
      ],
    ]);

    const excl = computeOrderPricing({
      requests: [{ menuItemId: 'item-1', quantity: 1, modifierOptionIds: [] }],
      menuMap,
      taxEnabled: true,
      taxPricingMode: 'EXCLUSIVE',
      defaultGstBps: 500,
      deliveryFeePaise: 3000,
    });
    expect(excl.subtotalPaise).toBe(20000);
    expect(excl.taxTotalPaise).toBe(1000); // 5% of ₹200 = ₹10
    expect(excl.totalPaise).toBe(24000); // 200 + 10 + 30
    expect(excl.items[0]!.cgstPaiseSnapshot + excl.items[0]!.sgstPaiseSnapshot).toBe(1000);

    const incl = computeOrderPricing({
      requests: [{ menuItemId: 'item-1', quantity: 1, modifierOptionIds: [] }],
      menuMap,
      taxEnabled: true,
      taxPricingMode: 'INCLUSIVE',
      defaultGstBps: 500,
      deliveryFeePaise: 0,
    });
    expect(incl.subtotalPaise).toBe(20000);
    expect(incl.totalPaise).toBe(20000);
    expect(incl.taxTotalPaise).toBe(Math.round((20000 * 500) / 10500));
  });

  it('rejects spoofed client prices/totals and computes authoritative menu pricing + immutable snapshot', async () => {
    const app = await makeApp();
    try {
      const cust = await loginCustomer(app, cafeASlug, cafeAId, makePhone('01'));
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);

      // Zod .strict() rejects totalPaise / unitPricePaise
      for (const badField of [
        { totalPaise: 1 },
        { unitPricePaise: 0 },
        { taxTotalPaise: 0 },
        { cafeId: cafeBId },
      ]) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/orders`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_customer: cust.cookie },
          payload: {
            channel: 'TAKEAWAY',
            items: [{ menuItemId: latteId, quantity: 1 }],
            ...badField,
          },
        });
        expect(res.statusCode).toBe(400);
      }

      // Valid order: Latte (18000) + Oat Milk (4000) = 22000 subtotal; 5% GST exclusive = 1100; total = 23100
      const ok = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: {
          channel: 'TAKEAWAY',
          items: [{ menuItemId: latteId, quantity: 1, modifierOptionIds: [oatMilkOptId] }],
        },
      });
      expect(ok.statusCode).toBe(201);
      const orderId = ok.json().data.orderId as string;
      expect(ok.json().data.subtotalPaise).toBe(22000);
      expect(ok.json().data.taxTotalPaise).toBe(1100);
      expect(ok.json().data.totalPaise).toBe(23100);
      expect(ok.json().data.orderStatus).toBe('PENDING_ACK');

      // Change menu price afterward -> order_items snapshot MUST remain 18000
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/items/${latteId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { basePricePaise: 25000 },
      });
      const dbItem = await adminPrisma.orderItem.findFirst({ where: { orderId } });
      expect(dbItem!.unitPricePaiseSnapshot).toBe(18000);

      // Restore price for downstream tests
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/items/${latteId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { basePricePaise: 18000 },
      });
    } finally {
      await app.close();
    }
  });

  it('idempotency prevents duplicates including simultaneous concurrent submissions', async () => {
    const app = await makeApp();
    try {
      const cust = await loginCustomer(app, cafeASlug, cafeAId, makePhone('02'));
      const key = randomUUID();

      // Missing Idempotency-Key -> 400
      const noKey = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN },
        cookies: { zip_customer: cust.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      expect(noKey.statusCode).toBe(400);
      expect(noKey.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      // Two simultaneous identical requests -> exactly 1 DB row, identical orderId!
      const [r1, r2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/orders`,
          headers: { origin: ORIGIN, 'idempotency-key': key },
          cookies: { zip_customer: cust.cookie },
          payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/orders`,
          headers: { origin: ORIGIN, 'idempotency-key': key },
          cookies: { zip_customer: cust.cookie },
          payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
        }),
      ]);
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 201]);
      expect(r1.json().data.orderId).toBe(r2.json().data.orderId);

      const count = await adminPrisma.order.count({ where: { cafeId: cafeAId, idempotencyKey: key } });
      expect(count).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('customer session is valid ONLY for its own cafe; customers see only their own orders; cross-cafe staff blocked', async () => {
    const app = await makeApp();
    try {
      const custA1 = await loginCustomer(app, cafeASlug, cafeAId, makePhone('03'));
      const custA2 = await loginCustomer(app, cafeASlug, cafeAId, makePhone('04'));
      const ownerB = await loginStaff(app, ownerBEmail, ownerBPass);

      // Customer from Cafe A attempting to order at Cafe B -> 403 CAFE_ACCESS_DENIED
      const wrongCafe = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeBSlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custA1.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      expect(wrongCafe.statusCode).toBe(403);
      expect(wrongCafe.json().error.code).toBe('CAFE_ACCESS_DENIED');

      // Customer 1 places an order in Cafe A
      const created = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custA1.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      expect(created.statusCode).toBe(201);
      const orderId = created.json().data.orderId as string;
      const trackingToken = created.json().data.trackingToken as string;

      // Customer 2 sees empty own-orders list, gets 404 tracking/cancelling Customer 1's order
      const list2 = await app.inject({
        method: 'GET',
        url: '/api/v1/customer/orders',
        cookies: { zip_customer: custA2.cookie },
      });
      expect(list2.statusCode).toBe(200);
      expect(list2.json().data.orders).toHaveLength(0);

      const trackOther = await app.inject({
        method: 'GET',
        url: `/api/v1/public/orders/${trackingToken}`,
        cookies: { zip_customer: custA2.cookie },
      });
      expect(trackOther.statusCode).toBe(404);

      const cancelOther = await app.inject({
        method: 'POST',
        url: `/api/v1/public/orders/${trackingToken}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_customer: custA2.cookie },
      });
      expect(cancelOther.statusCode).toBe(404);

      // Owner B gets 404 on every staff action against Cafe A's order & table
      const crossChecks = await Promise.all([
        app.inject({ method: 'GET', url: `/api/v1/staff/orders/${orderId}`, cookies: { zip_staff: ownerB } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${orderId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerB } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${orderId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerB } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${orderId}/reject`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerB }, payload: { reason: 'STAFF_REJECTED' } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${orderId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerB } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${orderId}/complete`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerB } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${orderId}/cancel`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerB }, payload: { reason: 'OTHER', note: 'cross' } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/tables/${tableAId}/close-session`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerB } }),
      ]);
      for (const r of crossChecks) {
        expect(r.statusCode).toBe(404);
      }
    } finally {
      await app.close();
    }
  });

  it('60s ACK expiry transitions PENDING_ACK -> EXPIRED (CAFE_DEVICE_NO_ACK) and blocks late ACK', async () => {
    const app = await makeApp();
    try {
      const cust = await loginCustomer(app, cafeASlug, cafeAId, makePhone('05'));
      const ownerA = await loginStaff(app, ownerAEmail, ownerAPass);

      const created = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      const orderId = created.json().data.orderId as string;

      // Move ackDeadlineAt into the past
      await adminPrisma.order.update({
        where: { id: orderId },
        data: { ackDeadlineAt: new Date(Date.now() - 1000) },
      });

      // Late ACK is rejected
      const lateAck = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
      });
      expect(lateAck.statusCode).toBe(409);

      // Ticker expires it cleanly
      const expiredCount = await runOrderAckExpiry(prisma, new Date());
      expect(expiredCount).toBeGreaterThanOrEqual(1);

      const dbOrder = await adminPrisma.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(dbOrder.orderStatus).toBe('EXPIRED');
      expect(dbOrder.cancelRejectReason).toBe('CAFE_DEVICE_NO_ACK');
      expect(dbOrder.paymentStatus).toBe('VOIDED');
    } finally {
      await app.close();
    }
  });

  it('first-time & delivery routing, returning direct-to-PREPARING, cancel permissions, offline pause, and BR-06 blocking', async () => {
    const app = await makeApp();
    try {
      const cust = await loginCustomer(app, cafeASlug, cafeAId, makePhone('06'));
      const ownerA = await loginStaff(app, ownerAEmail, ownerAPass);
      const mgrA = await loginStaff(app, mgrAEmail, mgrAPass);
      const barA = await loginStaff(app, barAEmail, barAPass);

      // 1) First-time customer takeaway -> ACK -> PENDING_ACCEPTANCE (BR-05)
      const first = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      const firstId = first.json().data.orderId as string;
      const firstToken = first.json().data.trackingToken as string;
      expect(first.json().data.isFirstTimeOrder).toBe(true);

      const ackFirst = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${firstId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barA },
      });
      expect(ackFirst.statusCode).toBe(200);
      expect(ackFirst.json().data.orderStatus).toBe('PENDING_ACCEPTANCE');

      // Accept -> PREPARING ("Make now", never QUEUED!)
      const acceptFirst = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${firstId}/accept`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barA },
      });
      expect(acceptFirst.json().data.orderStatus).toBe('PREPARING');

      // Customer CANNOT cancel once in PREPARING (BR-07)
      const custCancelFail = await app.inject({
        method: 'POST',
        url: `/api/v1/public/orders/${firstToken}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_customer: cust.cookie },
      });
      expect(custCancelFail.statusCode).toBe(409);

      // READY -> barista CANNOT cancel (403); complete & mark PAID so customer becomes returning & unblocked
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/orders/${firstId}/ready`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: barA },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/orders/${firstId}/cancel`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: barA },
            payload: { reason: 'OTHER', note: 'barista try' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/orders/${firstId}/complete`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: barA },
          })
        ).statusCode,
      ).toBe(200);

      // BR-06: COMPLETED + UNPAID blocks new advance order!
      const blockedBr06 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      expect(blockedBr06.statusCode).toBe(409);
      expect(blockedBr06.json().error.code).toBe('UNSETTLED_UNPAID_ORDER');

      // Mark first order PAID -> customer is now returning!
      await adminPrisma.order.update({ where: { id: firstId }, data: { paymentStatus: 'PAID' } });

      // 2) Returning takeaway -> ACK goes straight to PREPARING (never QUEUED!)
      const ret = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      const retId = ret.json().data.orderId as string;
      const ackRet = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${retId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barA },
      });
      expect(ackRet.json().data.orderStatus).toBe('PREPARING');

      // Manager CAN cancel READY order with reason + audit log
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${retId}/ready`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barA },
      });
      const mgrCancel = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${retId}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: mgrA },
        payload: { reason: 'SPOILAGE', note: 'Spilled drink' },
      });
      expect(mgrCancel.statusCode).toBe(200);
      expect(mgrCancel.json().data.orderStatus).toBe('CANCELLED');
      const cancelAudit = await adminPrisma.auditLog.findFirst({
        where: { cafeId: cafeAId, action: 'order.cancelled_by_staff', entityId: retId },
      });
      expect(cancelAudit).not.toBeNull();

      // 3) Delivery for returning customer STILL requires PENDING_ACCEPTANCE and OUT_FOR_DELIVERY
      const del = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: {
          channel: 'DELIVERY',
          deliveryAddress: '123 Main Street, Bhopal',
          items: [{ menuItemId: latteId, quantity: 1 }],
        },
      });
      expect(del.statusCode).toBe(201);
      expect(del.json().data.deliveryFeePaise).toBe(3000);
      const delId = del.json().data.orderId as string;

      const ackDel = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${delId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barA },
      });
      expect(ackDel.json().data.orderStatus).toBe('PENDING_ACCEPTANCE');

      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${delId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: barA } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${delId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: barA } });

      // Cannot skip OUT_FOR_DELIVERY on delivery
      const skipOfd = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${delId}/complete`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barA },
      });
      expect(skipOfd.statusCode).toBe(409);

      expect(
        (await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${delId}/out-for-delivery`, headers: { origin: ORIGIN }, cookies: { zip_staff: barA } })).statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${delId}/complete`, headers: { origin: ORIGIN }, cookies: { zip_staff: barA } })).statusCode,
      ).toBe(200);

      // 4) Pre-arrival order in future -> ACK -> NOT_YET -> customer CAN cancel
      const futureArrival = new Date(Date.now() + 60 * 60_000).toISOString();
      await adminPrisma.order.update({ where: { id: delId }, data: { paymentStatus: 'PAID' } });
      const pre = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: {
          channel: 'PRE_ARRIVAL',
          arrivalWindowStart: futureArrival,
          items: [{ menuItemId: latteId, quantity: 1 }],
        },
      });
      expect(pre.statusCode).toBe(201);
      const preId = pre.json().data.orderId as string;
      const preToken = pre.json().data.trackingToken as string;
      const ackPre = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${preId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barA },
      });
      expect(ackPre.json().data.orderStatus).toBe('NOT_YET');

      const custCancelNotYet = await app.inject({
        method: 'POST',
        url: `/api/v1/public/orders/${preToken}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_customer: cust.cookie },
      });
      expect(custCancelNotYet.statusCode).toBe(200);
      expect(custCancelNotYet.json().data.orderStatus).toBe('CANCELLED');

      // 5) Cafe offline pauses public ordering (BR-19), counter order still succeeds!
      await app.inject({
        method: 'PATCH',
        url: '/api/v1/staff/cafe/online-override',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { manualOfflineOverride: true },
      });
      const paused = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: latteId, quantity: 1 }] },
      });
      expect(paused.statusCode).toBe(422);
      expect(paused.json().error.code).toBe('CAFE_OFFLINE');

      const counterOk = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: barA },
        payload: {
          items: [{ menuItemId: latteId, quantity: 1 }],
          customerPhone: makePhone('99'),
          customerName: 'Walk-in Guest',
        },
      });
      expect(counterOk.statusCode).toBe(201);
      expect(counterOk.json().data.orderStatus).toBe('PREPARING');

      // Restore online status
      await adminPrisma.cafe.update({
        where: { id: cafeAId },
        data: { manualOfflineOverride: false, onlineStatus: 'ONLINE' },
      });
    } finally {
      await app.close();
    }
  });

  it('table QR opens/reuses table_session, partial unique index blocks duplicate active session, and auto-close ticker works', async () => {
    const app = await makeApp();
    try {
      const cust = await loginCustomer(app, cafeASlug, cafeAId, makePhone('07'));

      const o1 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: {
          channel: 'TABLE_QR',
          tableQrToken: tableAQrToken,
          items: [{ menuItemId: latteId, quantity: 1 }],
        },
      });
      expect(o1.statusCode).toBe(201);

      const o2 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: {
          channel: 'TABLE_QR',
          tableQrToken: tableAQrToken,
          items: [{ menuItemId: latteId, quantity: 1 }],
        },
      });
      expect(o2.statusCode).toBe(201);

      const db1 = await adminPrisma.order.findUniqueOrThrow({ where: { id: o1.json().data.orderId } });
      const db2 = await adminPrisma.order.findUniqueOrThrow({ where: { id: o2.json().data.orderId } });
      expect(db1.tableSessionId).not.toBeNull();
      expect(db1.tableSessionId).toBe(db2.tableSessionId);

      // Partial unique index rejects a second concurrent active session on the same table
      await expect(
        adminPrisma.tableSession.create({
          data: { cafeId: cafeAId, tableId: tableAId },
        }),
      ).rejects.toThrow(/unique|P2002/i);

      // Mark orders settled and push lastActivityAt past grace window -> auto-close ALL_ORDERS_SETTLED
      await adminPrisma.order.updateMany({
        where: { tableSessionId: db1.tableSessionId },
        data: { orderStatus: 'COMPLETED', paymentStatus: 'PAID' },
      });
      await adminPrisma.tableSession.update({
        where: { id: db1.tableSessionId! },
        data: { lastActivityAt: new Date(Date.now() - 20 * 60_000) },
      });
      const closed = await runTableSessionAutoClose(prisma, new Date());
      expect(closed).toBeGreaterThanOrEqual(1);

      const closedRow = await adminPrisma.tableSession.findUniqueOrThrow({
        where: { id: db1.tableSessionId! },
      });
      expect(closedRow.closedReason).toBe('ALL_ORDERS_SETTLED');
    } finally {
      await app.close();
    }
  });
});
