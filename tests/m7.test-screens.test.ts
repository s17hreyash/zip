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

describe('M7 — Plain Test Screens, Dev OTP Viewer & Unpaid Table Bills Finder', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let tableAQrToken: string;
  let deviceAId: string;
  let itemId: string;

  const ownerAEmail = `m7-oa-${suffix}@test.local`;
  const ownerBEmail = `m7-ob-${suffix}@test.local`;
  const pass = `M7Pass!${suffix}`;
  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m7-a-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: { slug: cafeASlug, name: 'M7 Cafe A', invoiceCafeCode: 'T1', timezone: 'Asia/Kolkata', onlineStatus: 'ONLINE' },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: { slug: `m7-b-${suffix}`, name: 'M7 Cafe B', invoiceCafeCode: 'T2', timezone: 'Asia/Kolkata', onlineStatus: 'ONLINE' },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    await adminPrisma.cafeSettings.createMany({
      data: [
        { cafeId: cafeAId, payAtPickupEnabled: true, directDeliveryEnabled: true },
        { cafeId: cafeBId, payAtPickupEnabled: true },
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

    const app = await makeApp('development');
    try {
      const loginA = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ORIGIN },
        payload: { identifier: ownerAEmail, password: pass },
      });
      const cookieA = extractCookie(loginA.headers['set-cookie'], 'zip_staff');
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookieA },
        payload: { deviceCode: 'K1', label: 'Counter K1', deviceType: 'SHARED_POS_KITCHEN', osPlatform: 'windows' },
      });
      deviceAId = devRes.json().data.id as string;

      const tblRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookieA },
        payload: { tableLabel: 'T1' },
      });
      tableAQrToken = tblRes.json().data.qrToken as string;

      const catRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookieA },
        payload: { name: 'Coffee' },
      });
      const itemRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookieA },
        payload: { categoryId: catRes.json().data.id, name: 'Filter Coffee', basePricePaise: 9000, prepTimeMin: 3 },
      });
      itemId = itemRes.json().data.id as string;

      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cookieA },
      });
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

  async function makeApp(nodeEnv: 'development' | 'test' | 'production') {
    const whatsapp =
      nodeEnv === 'production'
        ? undefined
        : new MockWhatsAppAdapter({ nodeEnv });
    return buildApp({
      logger: createLogger('silent'),
      prisma,
      nodeEnv,
      ...(whatsapp ? { whatsappAdapter: whatsapp } : {}),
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

  it('serves all plain M7 test screens with strict CSP in development and blocks them + dev OTP in production', async () => {
    const devApp = await makeApp('development');
    try {
      for (const p of ['/test', '/test/customer', '/test/kitchen', '/test/counter', '/test/styles.css', '/test/common.js', '/test/customer.js', '/test/kitchen.js', '/test/counter.js']) {
        const res = await devApp.inject({ method: 'GET', url: p });
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-security-policy']).toContain("script-src 'self'");
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      }
    } finally {
      await devApp.close();
    }

    const prodApp = await makeApp('production');
    try {
      expect((await prodApp.inject({ method: 'GET', url: '/test' })).statusCode).toBe(404);
      expect((await prodApp.inject({ method: 'GET', url: '/test/customer' })).statusCode).toBe(404);
      expect((await prodApp.inject({ method: 'GET', url: '/api/v1/dev/last-otp?cafeSlug=x&phone=+919876543210' })).statusCode).toBe(404);
    } finally {
      await prodApp.close();
    }
  });

  it('dev OTP lookup works in memory without DB storage, then runs full pre-arrival + unpaid table bill flow', async () => {
    const app = await makeApp('development');
    try {
      const loginA = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ORIGIN },
        payload: { identifier: ownerAEmail, password: pass },
      });
      const ownerACookie = extractCookie(loginA.headers['set-cookie'], 'zip_staff');

      const loginB = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ORIGIN },
        payload: { identifier: ownerBEmail, password: pass },
      });
      const ownerBCookie = extractCookie(loginB.headers['set-cookie'], 'zip_staff');

      // 1. Customer OTP via dev-only /api/v1/dev/last-otp (never persisted raw!)
      const phone = `+9192${Math.floor(10000000 + Math.random() * 89999999)}`;
      expect(
        (await app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
          headers: { origin: ORIGIN },
          payload: { phone },
        })).statusCode,
      ).toBe(200);

      const devOtpRes = await app.inject({
        method: 'GET',
        url: `/api/v1/dev/last-otp?cafeSlug=${encodeURIComponent(cafeASlug)}&phone=${encodeURIComponent(phone)}`,
      });
      expect(devOtpRes.statusCode).toBe(200);
      const otpCode = devOtpRes.json().data.otpCode as string;
      expect(otpCode).toMatch(/^\d{6}$/);

      // Ensure raw OTP is NOT in whatsapp_otp_challenges or notification_outbox
      const challenges = await adminPrisma.whatsappOtpChallenge.findMany({ where: { cafeId: cafeAId, phoneNormalized: phone } });
      expect(challenges.every((c) => !c.otpHash.includes(otpCode))).toBe(true);
      const outbox = await adminPrisma.notificationOutbox.findMany({ where: { cafeId: cafeAId } });
      expect(JSON.stringify(outbox)).not.toContain(otpCode);

      const ver = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        headers: { origin: ORIGIN },
        payload: { phone, otp: otpCode, displayName: 'M7 Tester' },
      });
      expect(ver.statusCode).toBe(200);
      const custCookie = extractCookie(ver.headers['set-cookie'], 'zip_customer');

      // 2. Full M7 pre-arrival flow: place -> ACK -> accept -> NOT_YET -> I've arrived -> PREPARING -> READY -> Cash -> COMPLETED
      const future = new Date(Date.now() + 2 * 60 * 60_000);
      const pre = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'PRE_ARRIVAL', arrivalWindowStart: future.toISOString(), items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(pre.statusCode).toBe(201);
      const preId = pre.json().data.orderId as string;
      const preTok = pre.json().data.trackingToken as string;

      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${preId}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerACookie }, payload: { deviceId: deviceAId } });
      const acc = await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${preId}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerACookie } });
      expect(acc.json().data.orderStatus).toBe('NOT_YET');

      const arrived = await app.inject({ method: 'POST', url: `/api/v1/public/orders/${preTok}/arrived`, headers: { origin: ORIGIN }, cookies: { zip_customer: custCookie } });
      expect(arrived.json().data.orderStatus).toBe('PREPARING');

      const ready = await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${preId}/ready`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerACookie } });
      expect(ready.json().data.orderStatus).toBe('READY');

      const paid = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${preId}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerACookie },
        payload: { method: 'CASH', amountPaise: 9000 },
      });
      expect(paid.json().data.paymentStatus).toBe('PAID');

      const comp = await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${preId}/complete`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerACookie } });
      expect(comp.json().data.orderStatus).toBe('COMPLETED');

      // 3. Unpaid table bills finder finds BOTH invoiced-closed unpaid AND open unpaid sessions, and isolates cafes!
      const t1 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      const t1Id = t1.json().data.orderId as string;
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t1Id}/ack`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerACookie } });
      await app.inject({ method: 'POST', url: `/api/v1/staff/orders/${t1Id}/accept`, headers: { origin: ORIGIN }, cookies: { zip_staff: ownerACookie } });
      const sess1Id = (await adminPrisma.order.findUniqueOrThrow({ where: { id: t1Id } })).tableSessionId!;
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sess1Id}/bill`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerACookie },
        payload: { deviceId: deviceAId },
      });

      // Second order starts a NEW open unpaid session; old invoiced session is CLOSED + UNPAID!
      const t2 = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: { channel: 'TABLE_QR', tableQrToken: tableAQrToken, items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      const sess2Id = (await adminPrisma.order.findUniqueOrThrow({ where: { id: t2.json().data.orderId } })).tableSessionId!;
      expect(sess2Id).not.toBe(sess1Id);

      const unpaidList = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/table-sessions?unpaidOnly=true',
        cookies: { zip_staff: ownerACookie },
      });
      expect(unpaidList.statusCode).toBe(200);
      const ids = (unpaidList.json().data.sessions as Array<{ id: string }>).map((s) => s.id);
      expect(ids).toContain(sess1Id);
      expect(ids).toContain(sess2Id);

      // Pay sess1 -> disappears from unpaidOnly=true!
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sess1Id}/payments`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: ownerACookie },
        payload: { method: 'CASH', amountPaise: 9000 },
      });
      const unpaidAfter = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/table-sessions?unpaidOnly=true',
        cookies: { zip_staff: ownerACookie },
      });
      const idsAfter = (unpaidAfter.json().data.sessions as Array<{ id: string }>).map((s) => s.id);
      expect(idsAfter).not.toContain(sess1Id);
      expect(idsAfter).toContain(sess2Id);

      // Cafe B sees ZERO of Cafe A's table sessions
      const cafeBList = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/table-sessions',
        cookies: { zip_staff: ownerBCookie },
      });
      expect(cafeBList.statusCode).toBe(200);
      expect(cafeBList.json().data.sessions).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
