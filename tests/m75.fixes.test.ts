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

describe('M7.5 Review Findings — Regression Suite', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeId: string;
  let cafeSlug: string;
  let deviceId: string;
  let tableQr: string;
  let itemId: string;
  let otherItemId: string;

  const ownerEmail = `m75f-o-${suffix}@test.local`;
  const pass = `M75F!${suffix}`;
  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeSlug = `m75f-${suffix}`;
    const cafe = await adminPrisma.cafe.create({
      data: { slug: cafeSlug, name: 'M75F Cafe', invoiceCafeCode: 'R1', timezone: 'Asia/Kolkata', onlineStatus: 'ONLINE' },
    });
    cafeId = cafe.id;
    createdCafeIds.push(cafeId);

    await adminPrisma.cafeSettings.create({ data: { cafeId, payAtPickupEnabled: true } });

    const u = await adminPrisma.user.create({
      data: { email: ownerEmail, fullName: 'Owner', passwordHash: await hashPassword(pass) },
    });
    createdUserIds.push(u.id);
    await adminPrisma.cafeMembership.create({
      data: { cafeId, userId: u.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
    });

    const app = await makeApp();
    try {
      const c = await loginStaff(app);
      const dev = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: c },
        payload: { deviceCode: 'R1', label: 'POS R1', deviceType: 'SHARED_POS_KITCHEN', osPlatform: 'windows' },
      });
      deviceId = dev.json().data.id as string;

      const tbl = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: c },
        payload: { tableLabel: 'T1' },
      });
      tableQr = tbl.json().data.qrToken as string;

      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: c },
        payload: { name: 'R Drinks' },
      });
      const it1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: c },
        payload: { categoryId: cat.json().data.id, name: 'Americano', basePricePaise: 15000, prepTimeMin: 2 },
      });
      const it2 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: c },
        payload: { categoryId: cat.json().data.id, name: 'Cappuccino', basePricePaise: 18000, prepTimeMin: 3 },
      });
      itemId = it1.json().data.id as string;
      otherItemId = it2.json().data.id as string;
      await app.inject({ method: 'POST', url: '/api/v1/staff/menu/publish', headers: { origin: ORIGIN }, cookies: { zip_staff: c } });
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

  async function loginStaff(app: Awaited<ReturnType<typeof makeApp>>) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier: ownerEmail, password: pass },
    });
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  async function loginCustomer(app: Awaited<ReturnType<typeof makeApp>>) {
    const phone = `+9190${Math.floor(10000000 + Math.random() * 89999999)}`;
    await app.inject({ method: 'POST', url: `/api/v1/public/${cafeSlug}/auth/otp/request`, headers: { origin: ORIGIN }, payload: { phone } });
    const otp = (await app.inject({ method: 'GET', url: `/api/v1/dev/last-otp?cafeSlug=${cafeSlug}&phone=${encodeURIComponent(phone)}` })).json().data.otpCode as string;
    const ver = await app.inject({ method: 'POST', url: `/api/v1/public/${cafeSlug}/auth/otp/verify`, headers: { origin: ORIGIN }, payload: { phone, otp, displayName: 'Guest' } });
    return extractCookie(ver.headers['set-cookie'], 'zip_customer');
  }

  it('1. settle rejects stale expectedTotalPaise / expectedRemainingPaise with 409 BILL_CHANGED and records nothing', async () => {
    const app = await makeApp();
    try {
      const c = await loginStaff(app);
      const cust = await loginCustomer(app);

      // Standalone order Rs 150
      const ord = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: c },
        payload: { deviceId, items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      const oId = ord.json().data.orderId as string;

      // Apply discount so real total becomes Rs 135 (13500)
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oId}/discount`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: c },
        payload: { discountType: 'PERCENT_BPS', discountValue: 1000, reason: 'Loyalty' },
      });

      // Stale settle expecting Rs 150 (15000) MUST reject 409 BILL_CHANGED and record NOTHING!
      const stale = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: c },
        payload: { method: 'CASH', deviceId, expectedTotalPaise: 15000, expectedRemainingPaise: 15000 },
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe('BILL_CHANGED');
      expect(await adminPrisma.payment.count({ where: { orderId: oId } })).toBe(0);
      expect(await adminPrisma.invoice.count({ where: { orderId: oId } })).toBe(0);

      // Fresh split settle with matching expected total & remaining works!
      const split1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: c },
        payload: { method: 'CASH', deviceId, amountPaise: 5000, expectedTotalPaise: 13500, expectedRemainingPaise: 13500 },
      });
      expect(split1.statusCode).toBe(201);
      expect(split1.json().data.paymentStatus).toBe('PARTIALLY_PAID');

      // Now stale expectedRemainingPaise (still 13500 instead of 8500) MUST reject 409 BILL_CHANGED!
      const staleRem = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${oId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: c },
        payload: { method: 'UPI', upiConfirmed: true, deviceId, expectedTotalPaise: 13500, expectedRemainingPaise: 13500 },
      });
      expect(staleRem.statusCode).toBe(409);
      expect(staleRem.json().error.code).toBe('BILL_CHANGED');
      expect(await adminPrisma.payment.count({ where: { orderId: oId } })).toBe(1);

      // Table session stale total check (another order added while staff viewed Rs 150!)
      const t1 = await app.inject({ method: 'POST', url: `/api/v1/public/${cafeSlug}/orders`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_customer: cust }, payload: { channel: 'TABLE_QR', tableQrToken: tableQr, items: [{ menuItemId: itemId, quantity: 1 }] } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t1.json().data.orderId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: c } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t1.json().data.orderId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: c } });
      const sessId = (await adminPrisma.order.findUniqueOrThrow({ where: { id: t1.json().data.orderId } })).tableSessionId!;

      const t2 = await app.inject({ method: 'POST', url: `/api/v1/public/${cafeSlug}/orders`, headers: { origin: ORIGIN, 'idempotency-key': randomUUID() }, cookies: { zip_customer: cust }, payload: { channel: 'TABLE_QR', tableQrToken: tableQr, items: [{ menuItemId: otherItemId, quantity: 1 }] } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t2.json().data.orderId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: c } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t2.json().data.orderId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: c } });

      const staleSess = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: c },
        payload: { method: 'CASH', deviceId, expectedTotalPaise: 15000, expectedRemainingPaise: 15000 },
      });
      expect(staleSess.statusCode).toBe(409);
      expect(staleSess.json().error.code).toBe('BILL_CHANGED');
      expect(await adminPrisma.payment.count({ where: { tableSessionId: sessId } })).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('2. createCounterOrder returns 409 IDEMPOTENCY_CONFLICT when same key is reused with different order payload', async () => {
    const app = await makeApp();
    try {
      const c = await loginStaff(app);
      const key = randomUUID();

      const first = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': key },
        cookies: { zip_staff: c },
        payload: { deviceId, customerName: 'Alice', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(first.statusCode).toBe(201);

      // Exact same payload replays 200
      const replay = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': key },
        cookies: { zip_staff: c },
        payload: { deviceId, customerName: 'Alice', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json().data.replayed).toBe(true);
      expect(replay.json().data.orderId).toBe(first.json().data.orderId);

      // Different quantity MUST return 409 IDEMPOTENCY_CONFLICT!
      const diffQty = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': key },
        cookies: { zip_staff: c },
        payload: { deviceId, customerName: 'Alice', items: [{ menuItemId: itemId, quantity: 2 }] },
      });
      expect(diffQty.statusCode).toBe(409);
      expect(diffQty.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

      // Different customerName MUST return 409 IDEMPOTENCY_CONFLICT!
      const diffName = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': key },
        cookies: { zip_staff: c },
        payload: { deviceId, customerName: 'Bob', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(diffName.statusCode).toBe(409);
      expect(diffName.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    } finally {
      await app.close();
    }
  });

  it('3. print 58mm and 80mm page size stylesheets load cleanly under strict style-src self CSP with no inline style in print.js', async () => {
    const app = await makeApp();
    try {
      const css58 = await app.inject({ method: 'GET', url: '/test/print-58.css' });
      const css80 = await app.inject({ method: 'GET', url: '/test/print-80.css' });
      const printJs = await app.inject({ method: 'GET', url: '/test/print.js' });
      const printHtml = await app.inject({ method: 'GET', url: '/test/print' });

      expect(css58.statusCode).toBe(200);
      expect(css58.body).toContain('size: 58mm auto');
      expect(css80.statusCode).toBe(200);
      expect(css80.body).toContain('size: 80mm auto');
      expect(printHtml.headers['content-security-policy']).toContain("style-src 'self'");
      expect(printHtml.headers['content-security-policy']).not.toContain('unsafe-inline');
      expect(printJs.body).not.toContain("createElement('style')");
    } finally {
      await app.close();
    }
  });
});
