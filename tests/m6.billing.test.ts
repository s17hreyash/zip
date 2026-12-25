import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  buildInvoicePrefix,
  formatInvoiceNumber,
  getIndianFinancialYear,
} from '../src/modules/billing/invoice-format.js';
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

describe('M6 — Payments, Split Payments, Discounts, Waive, Refunds, 16-Char Invoices & Day-End', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);
  const sharedGstin = `23AAAAA${String(Math.floor(1000 + Math.random() * 8999))}A1Z5`;

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let cafeBSlug: string;
  let deviceAId: string;
  let tableAId: string;
  let tableAQrToken: string;
  let item220Id: string;
  let item100Id: string;
  let itemExclId: string;
  let cafeBItemId: string;

  const ownerAEmail = `m6-oa-${suffix}@test.local`;
  const mgrAEmail = `m6-ma-${suffix}@test.local`;
  const staffAEmail = `m6-sa-${suffix}@test.local`;
  const ownerBEmail = `m6-ob-${suffix}@test.local`;
  const pass = `M6Pass!${suffix}`;

  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];
  const deliveredOtps = new Map<string, string>();

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m6-a-${suffix}`;
    cafeBSlug = `m6-b-${suffix}`;

    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: cafeASlug,
        name: 'M6 Cafe A',
        invoiceCafeCode: 'M1',
        gstin: sharedGstin,
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: {
        slug: cafeBSlug,
        name: 'M6 Cafe B',
        invoiceCafeCode: 'M2',
        gstin: sharedGstin,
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
          directDeliveryEnabled: true,
          taxEnabled: false,
          taxPricingMode: 'INCLUSIVE',
          defaultGstBps: 500,
          maxStaffDiscountBps: 0,
          maxManagerDiscountBps: 1500,
          maxManagerDiscountPaise: 50000,
        },
        {
          cafeId: cafeBId,
          payAtPickupEnabled: true,
          taxEnabled: false,
        },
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
        { cafeId: cafeAId, userId: uSA.id, role: 'BARISTA_STAFF', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeBId, userId: uOB.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    const app = await makeApp();
    try {
      const ownerACookie = await loginStaff(app, ownerAEmail);
      const ownerBCookie = await loginStaff(app, ownerBEmail);

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { deviceCode: 'C1', label: 'Counter 1', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
      });
      deviceAId = devRes.json().data.id as string;

      const tblRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { tableLabel: 'T1' },
      });
      tableAId = tblRes.json().data.id as string;
      tableAQrToken = tblRes.json().data.qrToken as string;

      const catA = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { name: 'Beverages' },
      });
      const catAId = catA.json().data.id as string;

      const i220 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { categoryId: catAId, name: 'Latte 220', basePricePaise: 22000, prepTimeMin: 3 },
      });
      item220Id = i220.json().data.id as string;

      const i100 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: { categoryId: catAId, name: 'Espresso 100', basePricePaise: 10000, prepTimeMin: 2 },
      });
      item100Id = i100.json().data.id as string;

      const iExcl = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
        payload: {
          categoryId: catAId,
          name: 'Cake 500',
          basePricePaise: 50000,
          gstRateBps: 500,
          prepTimeMin: 2,
        },
      });
      itemExclId = iExcl.json().data.id as string;

      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerACookie },
      });

      const catB = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerBCookie },
        payload: { name: 'B Drinks' },
      });
      const iB = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerBCookie },
        payload: { categoryId: catB.json().data.id, name: 'B Tea', basePricePaise: 12000, prepTimeMin: 2 },
      });
      cafeBItemId = iB.json().data.id as string;
      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerBCookie },
      });
    } finally {
      await app.close();
    }
  });

  afterAll(async () => {
    await adminPrisma.auditLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.dayEndClosing.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.priceMismatchFlag.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.offlineSyncBatch.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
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
    await adminPrisma.auditLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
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

  async function loginStaff(app: Awaited<ReturnType<typeof makeApp>>, email: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier: email, password: pass },
    });
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  async function loginCustomer(app: Awaited<ReturnType<typeof makeApp>>, slug = cafeASlug, cId = cafeAId) {
    const phone = `+9196${Math.floor(10000000 + Math.random() * 89999999)}`;
    await app.inject({
      method: 'POST',
      url: `/api/v1/public/${slug}/auth/otp/request`,
      headers: { origin: ORIGIN },
      payload: { phone },
    });
    const otp = deliveredOtps.get(`${cId}:${phone}`)!;
    const ver = await app.inject({
      method: 'POST',
      url: `/api/v1/public/${slug}/auth/otp/verify`,
      headers: { origin: ORIGIN },
      payload: { phone, otp, displayName: 'Guest' },
    });
    return extractCookie(ver.headers['set-cookie'], 'zip_customer');
  }

  async function createCounterOrder(
    app: Awaited<ReturnType<typeof makeApp>>,
    cookie: string,
    items: Array<{ menuItemId: string; quantity: number }>,
    deviceId?: string,
  ) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/orders',
      headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
      cookies: { zip_staff: cookie },
      payload: { items, ...(deviceId ? { deviceId } : {}) },
    });
    expect(res.statusCode).toBe(201);
    return res.json().data as { orderId: string; totalPaise: number; businessDate?: string };
  }

  it('invoice formatting stays <= 16 chars up to 999999 and computes Indian FY accurately', () => {
    expect(getIndianFinancialYear(new Date('2026-12-26T10:00:00Z'))).toBe('2627');
    expect(getIndianFinancialYear(new Date('2027-02-15T10:00:00Z'))).toBe('2627');
    expect(getIndianFinancialYear(new Date('2027-04-01T00:00:00+05:30'))).toBe('2728');
    expect(getIndianFinancialYear(new Date('2027-03-31T23:59:59+05:30'))).toBe('2627');

    const prefix = buildInvoicePrefix('A1', 'D1', '2627');
    const maxInv = formatInvoiceNumber(prefix, 999999);
    expect(maxInv).toBe('A1D1/2627/999999');
    expect(maxInv.length).toBe(16);
  });

  it('consolidated table session billing: 2 orders share 1 invoice, split payments mirror to both orders, standalone rejected', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail);
      const custCookie = await loginCustomer(app);

      const t1 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item220Id, quantity: 1 }] },
      });
      const t2 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      expect(t1.statusCode).toBe(201);
      expect(t2.statusCode).toBe(201);

      const o1Id = t1.json().data.orderId as string;
      const o2Id = t2.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1Id}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o1Id}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      const dbO1 = await adminPrisma.order.findUniqueOrThrow({ where: { id: o1Id } });
      const dbO2 = await adminPrisma.order.findUniqueOrThrow({ where: { id: o2Id } });
      expect(dbO1.tableSessionId).toBeTruthy();
      expect(dbO1.tableSessionId).toBe(dbO2.tableSessionId);
      const sessionId = dbO1.tableSessionId!;

      // Standalone order invoice & payment endpoints MUST reject dine-in table orders
      const badInv = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/invoice`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
      });
      expect(badInv.statusCode).toBe(409);
      expect(badInv.json().error.code).toBe('USE_TABLE_SESSION_BILLING');

      const badPay = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o1Id}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'CASH', amountPaise: 10000 },
      });
      expect(badPay.statusCode).toBe(409);
      expect(badPay.json().error.code).toBe('USE_TABLE_SESSION_BILLING');

      // Session split payment: Rs 100 Cash -> PARTIALLY_PAID on session AND both orders
      const sp1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'CASH', amountPaise: 10000 },
      });
      expect(sp1.statusCode).toBe(201);
      expect(sp1.json().data.paymentStatus).toBe('PARTIALLY_PAID');

      const afterSp1 = await adminPrisma.order.findMany({ where: { id: { in: [o1Id, o2Id] } } });
      expect(afterSp1.every((o) => o.paymentStatus === 'PARTIALLY_PAID')).toBe(true);

      // Session split payment: Rs 220 UPI -> PAID on session AND both orders
      const sp2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'UPI', amountPaise: 22000, upiReference: 'UTR1234' },
      });
      expect(sp2.statusCode).toBe(201);
      expect(sp2.json().data.paymentStatus).toBe('PAID');

      const afterSp2 = await adminPrisma.order.findMany({ where: { id: { in: [o1Id, o2Id] } } });
      expect(afterSp2.every((o) => o.paymentStatus === 'PAID')).toBe(true);

      // Concurrent bill generation for same session -> exactly 1 invoice!
      const [b1, b2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/table-sessions/${sessionId}/bill`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: ownerCookie },
          payload: { deviceId: deviceAId },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/table-sessions/${sessionId}/bill`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: ownerCookie },
          payload: { deviceId: deviceAId },
        }),
      ]);
      expect([b1.statusCode, b2.statusCode].sort()).toEqual([200, 201]);
      expect(b1.json().data.invoice.invoiceNumber).toBe(b2.json().data.invoice.invoiceNumber);
      expect(b1.json().data.invoice.totalPaise).toBe(32000);
      expect(b1.json().data.invoice.invoiceNumber.length).toBeLessThanOrEqual(16);

      const invCount = await adminPrisma.invoice.count({ where: { cafeId: cafeAId, tableSessionId: sessionId } });
      expect(invCount).toBe(1);

      // DB XOR constraint rejects setting BOTH order_id and table_session_id
      await expect(
        adminPrisma.$executeRaw`
          INSERT INTO invoices (id, cafe_id, order_id, table_session_id, invoice_series_id, device_id, financial_year, sequence_number, invoice_number, taxable_amount_paise, total_paise, issued_at)
          VALUES (${randomUUID()}::uuid, ${cafeAId}::uuid, ${o1Id}::uuid, ${sessionId}::uuid, ${b1.json().data.invoice.invoiceSeriesId}::uuid, ${deviceAId}::uuid, '2627', 999, 'BADXOR/2627/999', 100, 100, now())
        `,
      ).rejects.toThrow();

      // Close table session cleanly so other tests can reuse T1
      await adminPrisma.tableSession.update({
        where: { id: sessionId },
        data: { closedAt: new Date(), closedReason: 'STAFF_CLOSED' },
      });
    } finally {
      await app.close();
    }
  });

  it('discounts enforce role caps, mandatory reason, pre-GST EXCLUSIVE math, audit log, and lock after invoice', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail);
      const mgrCookie = await loginStaff(app, mgrAEmail);
      const staffCookie = await loginStaff(app, staffAEmail);

      // Turn on EXCLUSIVE GST temporarily
      await adminPrisma.cafeSettings.update({
        where: { cafeId: cafeAId },
        data: { taxEnabled: true, taxPricingMode: 'EXCLUSIVE' },
      });

      try {
        const ord = await createCounterOrder(app, ownerCookie, [{ menuItemId: itemExclId, quantity: 10 }]);
        // Subtotal 500000 (Rs 5000), GST 5% = 25000 (Rs 250), total = 525000
        expect(ord.totalPaise).toBe(525000);

        // Barista blocked when maxStaffDiscountBps = 0
        const bRes = await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${ord.orderId}/discount`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: staffCookie },
          payload: { discountType: 'PERCENT_BPS', discountValue: 500, reason: 'Friend' },
        });
        expect(bRes.statusCode).toBe(403);

        // Manager > 15% blocked
        const mPct = await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${ord.orderId}/discount`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: mgrCookie },
          payload: { discountType: 'PERCENT_BPS', discountValue: 2000, reason: 'Too high pct' },
        });
        expect(mPct.statusCode).toBe(403);

        // Manager > Rs 500 (50000 paise) blocked even though 12% <= 15% (12% of 5000 = Rs 600!)
        const mFlat = await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${ord.orderId}/discount`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: mgrCookie },
          payload: { discountType: 'PERCENT_BPS', discountValue: 1200, reason: 'Over Rs 500 cap' },
        });
        expect(mFlat.statusCode).toBe(403);

        // Owner requires non-empty reason
        const oNoReason = await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${ord.orderId}/discount`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerCookie },
          payload: { discountType: 'FLAT_PAISE', discountValue: 100000, reason: '   ' },
        });
        expect(oNoReason.statusCode).toBe(400);

        // Owner applies Rs 1000 pre-GST discount -> net taxable 400000, GST 5% = 20000, total = 420000
        const oOk = await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${ord.orderId}/discount`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerCookie },
          payload: { discountType: 'FLAT_PAISE', discountValue: 100000, reason: 'Founder comp' },
        });
        expect(oOk.statusCode).toBe(200);
        expect(oOk.json().data.discountPaise).toBe(100000);
        expect(oOk.json().data.taxTotalPaise).toBe(20000);
        expect(oOk.json().data.totalPaise).toBe(420000);

        const audit = await adminPrisma.auditLog.findFirst({
          where: { cafeId: cafeAId, entityId: ord.orderId, action: 'order.discount_applied' },
        });
        expect(audit?.reason).toBe('Founder comp');

        // Issue invoice -> subsequent discount modification blocked!
        const inv = await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${ord.orderId}/invoice`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerCookie },
          payload: { deviceId: deviceAId },
        });
        expect(inv.statusCode).toBe(201);
        expect(inv.json().data.invoice.taxableAmountPaise).toBe(400000);
        expect(inv.json().data.invoice.cgstPaise).toBe(10000);
        expect(inv.json().data.invoice.sgstPaise).toBe(10000);
        expect(inv.json().data.invoice.totalPaise).toBe(420000);

        const locked = await app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${ord.orderId}/discount`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerCookie },
          payload: { discountType: 'FLAT_PAISE', discountValue: 50000, reason: 'Too late' },
        });
        expect(locked.statusCode).toBe(409);
        expect(locked.json().error.code).toBe('INVOICE_ALREADY_ISSUED');
      } finally {
        await adminPrisma.cafeSettings.update({
          where: { cafeId: cafeAId },
          data: { taxEnabled: false, taxPricingMode: 'INCLUSIVE' },
        });
      }
    } finally {
      await app.close();
    }
  });

  it('split payments, idempotency replay, overpayment block, UPI verify & refund lifecycle', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail);
      const staffCookie = await loginStaff(app, staffAEmail);
      const ord = await createCounterOrder(app, ownerCookie, [{ menuItemId: item220Id, quantity: 1 }]);

      // Split 1: Rs 100 Cash (idempotent)
      const payKey1 = randomUUID();
      const p1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ord.orderId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': payKey1 },
        cookies: { zip_staff: staffCookie },
        payload: { method: 'CASH', amountPaise: 10000 },
      });
      expect(p1.statusCode).toBe(201);
      expect(p1.json().data.paymentStatus).toBe('PARTIALLY_PAID');

      // Replay with same key -> 200 replayed, no duplicate row!
      const p1Replay = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ord.orderId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': payKey1 },
        cookies: { zip_staff: staffCookie },
        payload: { method: 'CASH', amountPaise: 10000 },
      });
      expect(p1Replay.statusCode).toBe(200);
      expect(p1Replay.json().data.replayed).toBe(true);

      // Overpayment Rs 150 on remaining Rs 120 -> 409 OVERPAYMENT_NOT_ALLOWED
      const over = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ord.orderId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: staffCookie },
        payload: { method: 'UPI', amountPaise: 15000 },
      });
      expect(over.statusCode).toBe(409);
      expect(over.json().error.code).toBe('OVERPAYMENT_NOT_ALLOWED');

      // Split 2: Rs 120 UPI PENDING_VERIFICATION -> verify PAID
      const p2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ord.orderId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: staffCookie },
        payload: { method: 'UPI', amountPaise: 12000, status: 'PENDING_VERIFICATION', upiReference: '9988' },
      });
      expect(p2.statusCode).toBe(201);
      expect(p2.json().data.paymentStatus).toBe('PARTIALLY_PAID');

      const v2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${p2.json().data.payment.id}/verify`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: staffCookie },
        payload: { status: 'PAID' },
      });
      expect(v2.statusCode).toBe(200);
      expect(v2.json().data.paymentStatus).toBe('PAID');

      // Barista CANNOT refund (403)
      const badRefund = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${p1.json().data.payment.id}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: staffCookie },
        payload: { amountPaise: 10000, method: 'CASH', reason: 'Barista try' },
      });
      expect(badRefund.statusCode).toBe(403);

      // Owner refunds both payments -> REFUNDED
      const r1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${p1.json().data.payment.id}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { amountPaise: 10000, method: 'CASH', reason: 'Wrong item' },
      });
      expect(r1.statusCode).toBe(201);
      const r2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/payments/${p2.json().data.payment.id}/refunds`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { amountPaise: 12000, method: 'UPI', reason: 'Wrong item' },
      });
      expect(r2.statusCode).toBe(201);
      expect(r2.json().data.paymentStatus).toBe('REFUNDED');
    } finally {
      await app.close();
    }
  });

  it('simultaneous payments, discounts & invoice creations: no overpayment, no duplicate or skipped invoice numbers', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail);

      // 1) Simultaneous payments: two Rs 150 calls on a Rs 220 order -> exactly 1 succeeds, 1 gets 409!
      const payOrd = await createCounterOrder(app, ownerCookie, [{ menuItemId: item220Id, quantity: 1 }]);
      const [cp1, cp2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${payOrd.orderId}/payments`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: ownerCookie },
          payload: { method: 'CASH', amountPaise: 15000 },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${payOrd.orderId}/payments`,
          headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
          cookies: { zip_staff: ownerCookie },
          payload: { method: 'UPI', amountPaise: 15000 },
        }),
      ]);
      const payCodes = [cp1.statusCode, cp2.statusCode].sort();
      expect(payCodes).toEqual([201, 409]);
      const paidRows = await adminPrisma.payment.findMany({ where: { orderId: payOrd.orderId, status: 'PAID' } });
      expect(paidRows.reduce((s, r) => s + r.amountPaise, 0)).toBe(15000);

      // 2) Simultaneous discounts: serialized cleanly, exact totals preserved
      const discOrd = await createCounterOrder(app, ownerCookie, [{ menuItemId: item220Id, quantity: 2 }]);
      const [cd1, cd2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${discOrd.orderId}/discount`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerCookie },
          payload: { discountType: 'FLAT_PAISE', discountValue: 4000, reason: 'Promo A' },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/orders/${discOrd.orderId}/discount`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerCookie },
          payload: { discountType: 'PERCENT_BPS', discountValue: 1000, reason: 'Promo B' },
        }),
      ]);
      expect(cd1.statusCode).toBe(200);
      expect(cd2.statusCode).toBe(200);
      const dbDiscOrd = await adminPrisma.order.findUniqueOrThrow({ where: { id: discOrd.orderId } });
      expect(dbDiscOrd.totalPaise).toBe(dbDiscOrd.subtotalPaise - dbDiscOrd.discountPaise);
      expect([4000, 4400]).toContain(dbDiscOrd.discountPaise);

      // 3) Simultaneous invoice creations across 6 orders on a brand-new dedicated device -> strictly 1..6!
      const seqDevRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceCode: 'S9', label: 'Seq Test Dev', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
      });
      const seqDevId = seqDevRes.json().data.id as string;

      const sixOrders = await Promise.all(
        Array.from({ length: 6 }, () =>
          createCounterOrder(app, ownerCookie, [{ menuItemId: item100Id, quantity: 1 }], seqDevId),
        ),
      );
      const invResults = await Promise.all(
        sixOrders.map((o) =>
          app.inject({
            method: 'POST',
            url: `/api/v1/staff/orders/${o.orderId}/invoice`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: ownerCookie },
            payload: { deviceId: seqDevId },
          }),
        ),
      );
      expect(invResults.every((r) => r.statusCode === 201)).toBe(true);
      const seqNums = invResults
        .map((r) => r.json().data.invoice.sequenceNumber as number)
        .sort((a, b) => a - b);
      expect(seqNums).toEqual([1, 2, 3, 4, 5, 6]);
      const invNums = new Set(invResults.map((r) => r.json().data.invoice.invoiceNumber as string));
      expect(invNums.size).toBe(6);

      // GSTIN uniqueness across two cafes sharing 1 GSTIN
      const dupInvNum = invResults[0]!.json().data.invoice.invoiceNumber as string;
      const devB = await adminPrisma.device.create({
        data: { cafeId: cafeBId, deviceCode: 'S9', label: 'B Dev', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
      });
      const seriesB = await adminPrisma.invoiceSeries.create({
        data: { cafeId: cafeBId, deviceId: devB.id, financialYear: '2627', prefix: 'M2S9/2627', lastSequenceNumber: 1 },
      });
      const ordB = await adminPrisma.order.create({
        data: {
          cafeId: cafeBId,
          businessDate: new Date('2026-12-26T00:00:00.000Z'),
          orderNumber: 'B-001',
          channel: 'COUNTER',
          orderStatus: 'COMPLETED',
          paymentStatus: 'PAID',
          idempotencyKey: randomUUID(),
          subtotalPaise: 12000,
          totalPaise: 12000,
          taxPricingModeSnapshot: 'INCLUSIVE',
        },
      });
      await expect(
        adminPrisma.invoice.create({
          data: {
            cafeId: cafeBId,
            orderId: ordB.id,
            invoiceSeriesId: seriesB.id,
            deviceId: devB.id,
            gstin: sharedGstin,
            financialYear: '2627',
            sequenceNumber: 1,
            invoiceNumber: dupInvNum,
            taxableAmountPaise: 12000,
            totalPaise: 12000,
            issuedAt: new Date(),
          },
        }),
      ).rejects.toThrow();
    } finally {
      await app.close();
    }
  });

  it('BR-06 blocks new advance orders on COMPLETED+UNPAID/PARTIALLY_PAID until paid or Manager-waived; pre-prep cancel VOIDED does NOT block', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail);
      const mgrCookie = await loginStaff(app, mgrAEmail);
      const staffCookie = await loginStaff(app, staffAEmail);
      const custCookie = await loginCustomer(app);

      // Order 1: placed & cancelled before prep -> VOIDED (must NOT block)
      const c1 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      expect(c1.statusCode).toBe(201);
      const canc = await app.inject({
        method: 'POST',
        url: `/api/v1/public/orders/${c1.json().data.trackingToken}/cancel`,
        headers: { origin: ORIGIN },
        cookies: { zip_customer: custCookie },
      });
      expect(canc.statusCode).toBe(200);
      expect(canc.json().data.paymentStatus).toBe('VOIDED');

      // Order 2: ACK -> ACCEPT -> READY -> COMPLETED while UNPAID (blocks!)
      const c2 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: item220Id, quantity: 1 }] },
      });
      expect(c2.statusCode).toBe(201);
      const o2Id = c2.json().data.orderId as string;

      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${o2Id}/complete`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerCookie } });

      // Partial payment still blocks!
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o2Id}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'CASH', amountPaise: 10000 },
      });

      const blocked = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('UNSETTLED_UNPAID_ORDER');

      // Barista CANNOT waive
      const badWaive = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o2Id}/waive`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: staffCookie },
        payload: { reason: 'No show' },
      });
      expect(badWaive.statusCode).toBe(403);

      // Manager waives remaining Rs 120 -> WAIVED -> unblocks customer!
      const okWaive = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${o2Id}/waive`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: mgrCookie },
        payload: { reason: 'Customer walked out; waived by manager' },
      });
      expect(okWaive.statusCode).toBe(200);
      expect(okWaive.json().data.paymentStatus).toBe('WAIVED');
      expect(okWaive.json().data.waivedPaise).toBe(12000);

      const unblocked = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      expect(unblocked.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('UPI QR payload uses cafe settings & remaining balance; denies other customers', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail);
      const cust1 = await loginCustomer(app);
      const cust2 = await loginCustomer(app);

      const ordRes = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust1 },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: item220Id, quantity: 1 }] },
      });
      const orderId = ordRes.json().data.orderId as string;

      // Before UPI configured -> 422
      const unconf = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/orders/${orderId}/upi-qr`,
        cookies: { zip_staff: ownerCookie },
      });
      expect(unconf.statusCode).toBe(422);

      // Owner sets UPI
      await app.inject({
        method: 'PATCH',
        url: '/api/v1/staff/cafe/upi',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { upiId: 'zipcafe@okicici', upiPayeeName: 'ZIP Demo Cafe' },
      });

      // Record Rs 100 partial cash -> QR should ask for Rs 120.00!
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerCookie },
        payload: { method: 'CASH', amountPaise: 10000 },
      });

      const qrCust1 = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/orders/${orderId}/upi-qr`,
        cookies: { zip_customer: cust1 },
      });
      expect(qrCust1.statusCode).toBe(200);
      expect(qrCust1.json().data.amountPaise).toBe(12000);
      expect(qrCust1.json().data.qrPayload).toContain('pa=zipcafe%40okicici');
      expect(qrCust1.json().data.qrPayload).toContain('am=120.00');
      expect(qrCust1.json().data.qrPayload).toContain('cu=INR');

      const qrCust2 = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/orders/${orderId}/upi-qr`,
        cookies: { zip_customer: cust2 },
      });
      expect(qrCust2.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('day-end close blocks on unacknowledged mismatch without overrideReason, succeeds with reason + audit log, and blocks double close', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail);
      const staffCookie = await loginStaff(app, staffAEmail);
      const businessDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

      // Seed an unacknowledged price_mismatch_flag
      const mv = await adminPrisma.menuVersion.findFirstOrThrow({ where: { cafeId: cafeAId }, orderBy: { versionNumber: 'desc' } });
      const ord = await createCounterOrder(app, ownerCookie, [{ menuItemId: item100Id, quantity: 1 }]);
      const batch = await adminPrisma.offlineSyncBatch.create({
        data: { cafeId: cafeAId, deviceId: deviceAId, batchIdempotencyKey: randomUUID(), billsReceived: 1, billsFlagged: 1, status: 'COMPLETED_WITH_FLAGS' },
      });
      await adminPrisma.priceMismatchFlag.create({
        data: {
          cafeId: cafeAId,
          orderId: ord.orderId,
          syncBatchId: batch.id,
          clientMenuVersionId: null,
          serverMenuVersionId: mv.id,
          mismatchReason: 'UNKNOWN_MENU_VERSION',
          billedTotalPaise: 10000,
          expectedTotalPaise: 10000,
          diffDetailsJson: {},
        },
      });

      // Barista forbidden
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/staff/day-end/${businessDate}`, cookies: { zip_staff: staffCookie } })).statusCode,
      ).toBe(403);

      const preview = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/day-end/${businessDate}`,
        cookies: { zip_staff: ownerCookie },
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json().data.unacknowledgedMismatchCount).toBe(1);
      expect(preview.json().data.canCloseWithoutOverride).toBe(false);

      // Close without overrideReason -> 409 DAY_END_BLOCKED
      const blocked = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/day-end/${businessDate}/close`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { countedCashPaise: preview.json().data.expectedCashPaise, overrideReason: '' },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('DAY_END_BLOCKED');

      // Close WITH overrideReason -> 200 CLOSED + audit log
      const ok = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/day-end/${businessDate}/close`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: {
          countedCashPaise: preview.json().data.expectedCashPaise + 500,
          overrideReason: 'Will verify offline mismatch in morning',
          notes: 'Rs 5 extra float',
        },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data.status).toBe('CLOSED');
      expect(ok.json().data.cashVariancePaise).toBe(500);

      const audit = await adminPrisma.auditLog.findFirst({
        where: { cafeId: cafeAId, action: 'day_end.closed' },
      });
      expect(audit?.reason).toBe('Will verify offline mismatch in morning');

      // Double close -> 409 DAY_END_ALREADY_CLOSED
      const dup = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/day-end/${businessDate}/close`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { countedCashPaise: 0, overrideReason: 'Again' },
      });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error.code).toBe('DAY_END_ALREADY_CLOSED');
    } finally {
      await app.close();
    }
  });

  it('enforces strict cross-cafe isolation (404) on EVERY M6 endpoint', async () => {
    const app = await makeApp();
    try {
      const ownerACookie = await loginStaff(app, ownerAEmail);
      const ownerBCookie = await loginStaff(app, ownerBEmail);
      const custA = await loginCustomer(app);

      const ordA = await createCounterOrder(app, ownerACookie, [{ menuItemId: item220Id, quantity: 1 }]);
      const pA = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${ordA.orderId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerACookie },
        payload: { method: 'CASH', amountPaise: 5000 },
      });
      const payAId = pA.json().data.payment.id as string;

      const tA = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custA },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: item100Id, quantity: 1 }] },
      });
      const dbTA = await adminPrisma.order.findUniqueOrThrow({ where: { id: tA.json().data.orderId } });
      const sessAId = dbTA.tableSessionId!;

      // Cafe B Owner tries every Cafe A billing resource -> ALL must be 404!
      const probes = await Promise.all([
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${ordA.orderId}/discount`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerBCookie }, payload: { discountType: 'FLAT_PAISE', discountValue: 100, reason: 'x' } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${ordA.orderId}/payments`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_staff: ownerBCookie }, payload: { method: 'CASH', amountPaise: 100 } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${ordA.orderId}/waive`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerBCookie }, payload: { reason: 'x' } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/orders/${ordA.orderId}/invoice`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerBCookie } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/orders/${ordA.orderId}/upi-qr`, cookies: { zip_staff: ownerBCookie } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/table-sessions/${sessAId}/discount`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerBCookie }, payload: { discountType: 'FLAT_PAISE', discountValue: 100, reason: 'x' } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/table-sessions/${sessAId}/payments`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_staff: ownerBCookie }, payload: { method: 'CASH', amountPaise: 100 } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/table-sessions/${sessAId}/waive`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerBCookie }, payload: { reason: 'x' } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/table-sessions/${sessAId}/bill`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_staff: ownerBCookie } }),
        app.inject({ method: 'GET', url: `/api/v1/staff/table-sessions/${sessAId}/upi-qr`, cookies: { zip_staff: ownerBCookie } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/payments/${payAId}/verify`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerBCookie }, payload: { status: 'PAID' } }),
        app.inject({ method: 'POST', url: `/api/v1/staff/payments/${payAId}/refunds`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerBCookie }, payload: { amountPaise: 100, method: 'CASH', reason: 'x' } }),
      ]);
      for (const res of probes) {
        expect(res.statusCode).toBe(404);
      }
      // Ensure Cafe B menu item unused warning doesn't happen
      expect(cafeBItemId).toBeTruthy();
    } finally {
      await app.close();
    }
  });
});
