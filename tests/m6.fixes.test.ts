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

describe('Part A — M6 Review Findings (Regression Suite)', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let deviceAId: string;
  let tableAQrToken: string;
  let item200Id: string;
  let item100Id: string;

  const ownerAEmail = `m6f-oa-${suffix}@test.local`;
  const pass = `M6FPass!${suffix}`;
  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];
  const deliveredOtps = new Map<string, string>();

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m6f-a-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: cafeASlug,
        name: 'M6F Cafe A',
        invoiceCafeCode: 'F1',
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
        taxEnabled: true,
        taxPricingMode: 'EXCLUSIVE',
        defaultGstBps: 500,
        deliveryAcceptTimeoutSec: 60,
      },
    });

    const uOA = await adminPrisma.user.create({
      data: { email: ownerAEmail, fullName: 'Owner M6F', passwordHash: await hashPassword(pass) },
    });
    createdUserIds.push(uOA.id);
    await adminPrisma.cafeMembership.create({
      data: { cafeId: cafeAId, userId: uOA.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
    });

    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app);
      const dev = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceCode: 'F1', label: 'Counter F1', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
      });
      deviceAId = dev.json().data.id as string;

      const tbl = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { tableLabel: 'T-F1' },
      });
      tableAQrToken = tbl.json().data.qrToken as string;

      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { name: 'F Menu' },
      });
      const catId = cat.json().data.id as string;

      const i200 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { categoryId: catId, name: 'Item 200', basePricePaise: 20000, gstRateBps: 500, prepTimeMin: 2 },
      });
      item200Id = i200.json().data.id as string;

      const i100 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { categoryId: catId, name: 'Item 100', basePricePaise: 10000, gstRateBps: 500, prepTimeMin: 2 },
      });
      item100Id = i100.json().data.id as string;

      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
      });
    } finally {
      await app.close();
    }
  });

  afterAll(async () => {
    await adminPrisma.auditLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.dayEndClosing.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.refund.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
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

  async function loginStaff(app: Awaited<ReturnType<typeof makeApp>>) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier: ownerAEmail, password: pass },
    });
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  async function loginCustomer(app: Awaited<ReturnType<typeof makeApp>>) {
    const phone = `+9193${Math.floor(10000000 + Math.random() * 89999999)}`;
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
      payload: { phone, otp, displayName: 'F Guest' },
    });
    return extractCookie(ver.headers['set-cookie'], 'zip_customer');
  }

  it('1. once a table session is invoiced, simultaneous new orders start ONE new session while the old session remains payable', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app);
      const cust1 = await loginCustomer(app);
      const cust2 = await loginCustomer(app);

      // Session 1 order -> ACK & ACCEPT -> invoice (still UNPAID!)
      const o1 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust1 },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      const o1Id = o1.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1Id}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1Id}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      const dbO1 = await adminPrisma.order.findUniqueOrThrow({ where: { id: o1Id } });
      const oldSessionId = dbO1.tableSessionId!;

      const bill1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${oldSessionId}/bill`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceId: deviceAId },
      });
      expect(bill1.statusCode).toBe(201);

      // Two simultaneous new orders at the SAME table -> MUST create ONE new session (different from oldSessionId!)
      const [n1, n2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/orders`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_customer: cust1 },
          payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item100Id, quantity: 1 }] },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/orders`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_customer: cust2 },
          payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item100Id, quantity: 1 }] },
        }),
      ]);
      expect(n1.statusCode).toBe(201);
      expect(n2.statusCode).toBe(201);

      const dbN1 = await adminPrisma.order.findUniqueOrThrow({ where: { id: n1.json().data.orderId } });
      const dbN2 = await adminPrisma.order.findUniqueOrThrow({ where: { id: n2.json().data.orderId } });
      expect(dbN1.tableSessionId).toBe(dbN2.tableSessionId);
      expect(dbN1.tableSessionId).not.toBe(oldSessionId);

      // Old invoiced session MUST still be payable!
      const payOld = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${oldSessionId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'CASH', amountPaise: 10500 },
      });
      expect(payOld.statusCode).toBe(201);
      expect(payOld.json().data.paymentStatus).toBe('PAID');

      // Clean up open session
      await adminPrisma.tableSession.update({
        where: { id: dbN1.tableSessionId! },
        data: { closedAt: new Date(), closedReason: 'STAFF_CLOSED' },
      });
    } finally {
      await app.close();
    }
  });

  it('2. cancelling an order clamps session flat discount so billing works, AND day-end reflects session discounts in sales & tax', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app);
      const cust = await loginCustomer(app);
      const businessDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

      // Two orders: Rs 200 + Rs 100 = Rs 300 (+5% excl GST)
      const oA = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item200Id, quantity: 1 }] },
      });
      const oB = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      const oAId = oA.json().data.orderId as string;
      const oBId = oB.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oAId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oAId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oBId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oBId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });

      const sessId = (await adminPrisma.order.findUniqueOrThrow({ where: { id: oAId } })).tableSessionId!;

      // Apply Rs 250 flat discount (valid on Rs 300 subtotal!)
      const dRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessId}/discount`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { discountType: 'FLAT_PAISE', discountValue: 25000, reason: 'VIP table' },
      });
      expect(dRes.statusCode).toBe(200);

      // Cancel Rs 200 order -> remaining subtotal is Rs 100! Discount MUST clamp cleanly, NOT break billing!
      const cRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oAId}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { reason: 'OUT_OF_STOCK', note: 'Ran out of item 200' },
      });
      expect(cRes.statusCode).toBe(200);

      // Complete remaining Rs 100 order and verify billing succeeds (0 net total after clamped Rs 100 discount)
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oBId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oBId}/complete`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });

      const billRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessId}/bill`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceId: deviceAId },
      });
      expect(billRes.statusCode).toBe(201);
      expect(billRes.json().data.invoice.totalPaise).toBe(0);
      expect(billRes.json().data.invoice.discountPaise).toBe(10000);

      // Close session and create a fresh completed session with Rs 200 item - Rs 100 flat discount = Rs 100 + Rs 5 tax = Rs 105
      await adminPrisma.tableSession.update({ where: { id: sessId }, data: { closedAt: new Date(), closedReason: 'STAFF_CLOSED' } });

      const previewBefore = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/day-end/${businessDate}`,
        cookies: { zip_staff: ownerCookie },
      });
      const salesBefore = BigInt(previewBefore.json().data.totalSalesPaise);
      const taxBefore = BigInt(previewBefore.json().data.totalTaxPaise);

      const oC = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item200Id, quantity: 1 }] },
      });
      const oCId = oC.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oCId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oCId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      const sess2Id = (await adminPrisma.order.findUniqueOrThrow({ where: { id: oCId } })).tableSessionId!;
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sess2Id}/discount`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { discountType: 'FLAT_PAISE', discountValue: 10000, reason: 'Half off' },
      });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oCId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${oCId}/complete`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });

      const previewAfter = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/day-end/${businessDate}`,
        cookies: { zip_staff: ownerCookie },
      });
      // Expect +10500 paise sales (10000 net + 500 GST) and +500 paise tax (NOT +21000 / +1000!)
      expect(BigInt(previewAfter.json().data.totalSalesPaise) - salesBefore).toBe(10500n);
      expect(BigInt(previewAfter.json().data.totalTaxPaise) - taxBefore).toBe(500n);

      await adminPrisma.tableSession.update({ where: { id: sess2Id }, data: { closedAt: new Date(), closedReason: 'STAFF_CLOSED' } });
    } finally {
      await app.close();
    }
  });

  it('3. cancelling, rejecting, or expiring a paid or part-paid order marks it REFUND_PENDING', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app);
      const cust = await loginCustomer(app);

      // 3a: Customer cancels a PARTIALLY_PAID order before PREPARING
      const o1 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: item200Id, quantity: 1 }] },
      });
      const o1Id = o1.json().data.orderId as string;
      const o1Tok = o1.json().data.trackingToken as string;
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'CASH', amountPaise: 10000 },
      });
      const canc1 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/orders/${o1Tok}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_customer: cust },
      });
      expect(canc1.statusCode).toBe(200);
      expect(canc1.json().data.paymentStatus).toBe('REFUND_PENDING');

      // 3b: Staff rejects a PAID delivery order
      const o2 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: { channel: 'DELIVERY', deliveryAddress: '12 Test Street, Bhopal', items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      const o2Id = o2.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o2Id}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'UPI', amountPaise: 10500 },
      });
      const rej = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o2Id}/reject`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { reason: 'DELIVERY_UNAVAILABLE' },
      });
      expect(rej.statusCode).toBe(200);
      expect(rej.json().data.paymentStatus).toBe('REFUND_PENDING');

      // 3c: Expiring a PARTIALLY_PAID unaccepted delivery order marks it REFUND_PENDING
      const o3 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: { channel: 'DELIVERY', deliveryAddress: '13 Test Street, Bhopal', items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      const o3Id = o3.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o3Id}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o3Id}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'CASH', amountPaise: 5000 },
      });
      await adminPrisma.order.update({
        where: { id: o3Id },
        data: { confirmedAt: new Date(Date.now() - 120_000) },
      });
      await runUnacceptedOrderExpiry(prisma, new Date());
      const dbO3 = await adminPrisma.order.findUniqueOrThrow({ where: { id: o3Id } });
      expect(dbO3.orderStatus).toBe('EXPIRED');
      expect(dbO3.paymentStatus).toBe('REFUND_PENDING');
    } finally {
      await app.close();
    }
  });

  it('4. blocks invoicing unaccepted orders AND blocks cancelling an invoiced order', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app);
      const cust = await loginCustomer(app);

      // Unaccepted PENDING_ACK order cannot be invoiced!
      const ord = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: { channel: 'DELIVERY', deliveryAddress: '20 Invoice Block Rd', items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      const ordId = ord.json().data.orderId as string;

      const invPendingAck = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ordId}/invoice`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceId: deviceAId },
      });
      expect(invPendingAck.statusCode).toBe(409);

      // ACK -> PENDING_ACCEPTANCE -> still cannot be invoiced!
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${ordId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      const invPendingAcc = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ordId}/invoice`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceId: deviceAId },
      });
      expect(invPendingAcc.statusCode).toBe(409);

      // Accept -> now invoicable!
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${ordId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      const invOk = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ordId}/invoice`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceId: deviceAId },
      });
      expect(invOk.statusCode).toBe(201);

      // Now cancelling the invoiced order MUST be blocked with clear error!
      const cancelBlocked = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ordId}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { reason: 'OTHER', note: 'Try cancel after invoice' },
      });
      expect(cancelBlocked.statusCode).toBe(409);
      expect(cancelBlocked.json().error.code).toBe('INVOICED_ORDER_CANNOT_BE_CANCELLED');
    } finally {
      await app.close();
    }
  });

  it('5. kitchen snapshot uses bounded xid cursor (does NOT scan past events) and still emits new events with no loss', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app);
      const ord = await adminPrisma.order.create({
        data: {
          cafeId: cafeAId,
          businessDate: new Date('2026-12-26T00:00:00.000Z'),
          orderNumber: `BND-${Math.floor(100 + Math.random() * 899)}`,
          channel: 'TAKEAWAY',
          orderStatus: 'PREPARING',
          paymentStatus: 'UNPAID',
          idempotencyKey: randomUUID(),
          subtotalPaise: 10000,
          totalPaise: 10000,
          taxPricingModeSnapshot: 'EXCLUSIVE',
        },
      });

      // Seed 600 historical events (exceeds any per-query bound)
      await adminPrisma.orderStatusEvent.createMany({
        data: Array.from({ length: 600 }, (_, idx) => ({
          cafeId: cafeAId,
          orderId: ord.id,
          fromStatus: 'PENDING_ACK' as const,
          toStatus: 'PREPARING' as const,
          actorType: 'system',
          reason: `HIST_${idx}`,
        })),
      });

      const snap = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/snapshot',
        cookies: { zip_staff: ownerCookie },
      });
      expect(snap.statusCode).toBe(200);
      const cursor = snap.json().data.lastEventId as string;
      // Bounded MVCC cursor MUST be xid-prefixed (never scans past committed rows!)
      expect(cursor).toMatch(/^x\d+/);

      // Now insert 1 fresh event -> SSE MUST receive ONLY that 1 new event (not any of the 600 historical events!)
      await adminPrisma.orderStatusEvent.create({
        data: {
          cafeId: cafeAId,
          orderId: ord.id,
          fromStatus: 'PREPARING',
          toStatus: 'READY',
          actorType: 'system',
          reason: 'FRESH_AFTER_SNAP',
        },
      });

      const sse = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/stream?once=1',
        headers: { 'last-event-id': cursor },
        cookies: { zip_staff: ownerCookie },
      });
      expect(sse.statusCode).toBe(200);
      expect(sse.body).toContain('FRESH_AFTER_SNAP');
      expect(sse.body).not.toContain('HIST_0');
      expect(sse.body).not.toContain('HIST_599');
    } finally {
      await app.close();
    }
  });
});
