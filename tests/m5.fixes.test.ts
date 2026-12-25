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

function parseSseEvents(rawBody: string): Array<{ id: string; event: string; data: Record<string, unknown> }> {
  const blocks = rawBody.split('\n\n').map((b) => b.trim()).filter(Boolean);
  const out: Array<{ id: string; event: string; data: Record<string, unknown> }> = [];
  for (const block of blocks) {
    if (block.startsWith(':')) continue;
    let id = '';
    let event = '';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) id = line.slice(4);
      else if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data = line.slice(6);
    }
    if (data) out.push({ id, event, data: JSON.parse(data) });
  }
  return out;
}

describe('Part A — M5 Review Findings (Regression Suite)', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  let txAdminA: PrismaClient;
  let txAdminB: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let itemId: string;
  let ownerAUserId: string;
  let ownerAMembershipId: string;

  const ownerAEmail = `m5f-owner-${suffix}@test.local`;
  const ownerAPass = `OwnerA!${suffix}-pw`;
  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];
  const deliveredOtps = new Map<string, string>();

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);
    txAdminA = createPrismaClient(testAdminDbUrl);
    txAdminB = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m5f-a-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: cafeASlug,
        name: 'M5F Cafe A',
        invoiceCafeCode: 'W1',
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
        deliveryAcceptTimeoutSec: 600,
      },
    });

    // Overnight hours: Friday (5) open 18:00–02:00, Saturday (6) CLOSED!
    await adminPrisma.cafeOperatingHours.createMany({
      data: [
        { cafeId: cafeAId, dayOfWeek: 0, isClosed: true, openTimeLocal: null, closeTimeLocal: null },
        { cafeId: cafeAId, dayOfWeek: 1, isClosed: true, openTimeLocal: null, closeTimeLocal: null },
        { cafeId: cafeAId, dayOfWeek: 2, isClosed: true, openTimeLocal: null, closeTimeLocal: null },
        { cafeId: cafeAId, dayOfWeek: 3, isClosed: true, openTimeLocal: null, closeTimeLocal: null },
        { cafeId: cafeAId, dayOfWeek: 4, isClosed: true, openTimeLocal: null, closeTimeLocal: null },
        {
          cafeId: cafeAId,
          dayOfWeek: 5,
          isClosed: false,
          openTimeLocal: new Date('1970-01-01T18:00:00.000Z'),
          closeTimeLocal: new Date('1970-01-01T02:00:00.000Z'),
        },
        { cafeId: cafeAId, dayOfWeek: 6, isClosed: true, openTimeLocal: null, closeTimeLocal: null },
      ],
    });

    const uO = await adminPrisma.user.create({
      data: { email: ownerAEmail, fullName: 'OA', passwordHash: await hashPassword(ownerAPass) },
    });
    ownerAUserId = uO.id;
    createdUserIds.push(ownerAUserId);

    const mO = await adminPrisma.cafeMembership.create({
      data: { cafeId: cafeAId, userId: ownerAUserId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
    });
    ownerAMembershipId = mO.id;

    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);
      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { name: 'Late Night' },
      });
      const item = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { categoryId: cat.json().data.id, name: 'Cold Brew', basePricePaise: 16000, prepTimeMin: 4 },
      });
      itemId = item.json().data.id as string;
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
    await adminPrisma.orderStatusEvent.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.preArrivalDetail.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.orderItemModifier.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.orderItem.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.order.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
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
    await Promise.all([
      txAdminA.$disconnect(),
      txAdminB.$disconnect(),
      adminPrisma.$disconnect(),
      prisma.$disconnect(),
    ]);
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

  async function loginStaff(app: Awaited<ReturnType<typeof makeApp>>, email: string, password: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier: email, password },
    });
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  async function loginCustomer(app: Awaited<ReturnType<typeof makeApp>>) {
    const phone = `+9194${Math.floor(10000000 + Math.random() * 89999999)}`;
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
      payload: { phone, otp, displayName: 'Night Owl' },
    });
    return extractCookie(ver.headers['set-cookie'], 'zip_customer');
  }

  it('1. kitchen SSE does NOT lose out-of-order committed events from overlapping transactions', async () => {
    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);
      const ord = await adminPrisma.order.create({
        data: {
          cafeId: cafeAId,
          businessDate: new Date('2026-12-26T00:00:00.000Z'),
          orderNumber: `OV-${Math.floor(100 + Math.random() * 899)}`,
          channel: 'TAKEAWAY',
          orderStatus: 'PREPARING',
          paymentStatus: 'UNPAID',
          idempotencyKey: randomUUID(),
          subtotalPaise: 16000,
          totalPaise: 16000,
          taxPricingModeSnapshot: 'INCLUSIVE',
        },
      });

      const snap = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/snapshot',
        cookies: { zip_staff: ownerCookie },
      });
      const startCursor = snap.json().data.lastEventId as string;

      // Overlapping transactions: Tx A inserts FIRST (lower seq id) and stays open;
      // Tx B inserts SECOND (higher seq id) and COMMITS first!
      let releaseTxA!: () => void;
      let txAInserted!: () => void;
      const txAReady = new Promise<void>((res) => {
        txAInserted = res;
      });
      const txAGate = new Promise<void>((res) => {
        releaseTxA = res;
      });

      let eventAId = '';
      let eventBId = '';

      const txAPromise = txAdminA.$transaction(async (tx) => {
        const evA = await tx.orderStatusEvent.create({
          data: {
            cafeId: cafeAId,
            orderId: ord.id,
            fromStatus: 'PENDING_ACK',
            toStatus: 'PREPARING',
            actorType: 'system',
            reason: 'TX_A_OLDER_ID',
          },
        });
        eventAId = evA.id.toString();
        txAInserted();
        await txAGate;
      });

      await txAReady;

      await txAdminB.$transaction(async (tx) => {
        const evB = await tx.orderStatusEvent.create({
          data: {
            cafeId: cafeAId,
            orderId: ord.id,
            fromStatus: 'PREPARING',
            toStatus: 'READY',
            actorType: 'system',
            reason: 'TX_B_NEWER_ID',
          },
        });
        eventBId = evB.id.toString();
      });

      expect(BigInt(eventBId)).toBeGreaterThan(BigInt(eventAId));

      // Poll 1 while Tx A is STILL uncommitted -> sees ONLY evB
      const sse1 = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/stream?once=1',
        headers: { 'last-event-id': startCursor },
        cookies: { zip_staff: ownerCookie },
      });
      const events1 = parseSseEvents(sse1.body);
      expect(events1.map((e) => e.data.reason)).toContain('TX_B_NEWER_ID');
      const cursorAfterPoll1 = events1[events1.length - 1]!.id;

      // NOW commit Tx A (older seq id!)
      releaseTxA();
      await txAPromise;

      // Poll 2 reconnecting with cursorAfterPoll1 -> MUST receive evA without duplicating evB!
      const sse2 = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/stream?once=1',
        headers: { 'last-event-id': cursorAfterPoll1 },
        cookies: { zip_staff: ownerCookie },
      });
      const events2 = parseSseEvents(sse2.body);
      expect(events2.map((e) => e.data.reason)).toEqual(['TX_A_OLDER_ID']);
    } finally {
      await app.close();
    }
  });

  it('2. open SSE stream closes promptly when its session is revoked OR server shuts down', async () => {
    const app = await makeApp();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);

      // Test 2a: open SSE stream closes when session is revoked
      const ac1 = new AbortController();
      const res1 = await fetch(`http://127.0.0.1:${port}/api/v1/staff/kitchen/stream`, {
        headers: { cookie: `zip_staff=${ownerCookie}` },
        signal: ac1.signal,
      });
      expect(res1.status).toBe(200);
      const reader1 = res1.body!.getReader();

      // Revoke session directly in DB
      await adminPrisma.staffSession.updateMany({
        where: { userId: ownerAUserId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      const closedWithin3s = await Promise.race([
        (async () => {
          try {
            while (true) {
              const { done } = await reader1.read();
              if (done) return true;
            }
          } catch {
            return true;
          }
        })(),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3500)),
      ]);
      ac1.abort();
      expect(closedWithin3s).toBe(true);

      // Test 2b: open SSE stream closes immediately on app.close()
      const freshCookie = await loginStaff(app, ownerAEmail, ownerAPass);
      const res2 = await fetch(`http://127.0.0.1:${port}/api/v1/staff/kitchen/stream`, {
        headers: { cookie: `zip_staff=${freshCookie}` },
      });
      expect(res2.status).toBe(200);
      const reader2 = res2.body!.getReader();

      const closePromise = app.close();
      const serverShutdownClosed = await Promise.race([
        (async () => {
          try {
            while (true) {
              const { done } = await reader2.read();
              if (done) return true;
            }
          } catch {
            return true;
          }
        })(),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2500)),
      ]);
      await closePromise;
      expect(serverShutdownClosed).toBe(true);
    } finally {
      // Ensure membership stays active for subsequent tests
      await adminPrisma.cafeMembership.update({
        where: { id: ownerAMembershipId },
        data: { isActive: true, status: 'ACTIVE' },
      });
    }
  });

  it('3. overnight hours allow times after midnight belonging to the previous day even when today is CLOSED', async () => {
    const app = await makeApp();
    try {
      const custCookie = await loginCustomer(app);
      // There is ALWAYS a unique 01:00 IST within the next (0, 24h] window!
      const now = new Date();
      const todayStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(now);
      let target = new Date(`${todayStr}T01:00:00+05:30`);
      if (target.getTime() <= now.getTime() + 60_000) {
        const tomorrow = new Date(now.getTime() + 24 * 60 * 60_000);
        const tomorrowStr = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Kolkata',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(tomorrow);
        target = new Date(`${tomorrowStr}T01:00:00+05:30`);
      }

      const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
      const targetWk = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
      }).format(target);
      const targetDow = weekdayMap[targetWk]!;
      const prevDow = (targetDow + 6) % 7;

      await adminPrisma.cafeOperatingHours.deleteMany({ where: { cafeId: cafeAId } });
      await adminPrisma.cafeOperatingHours.createMany({
        data: [
          {
            cafeId: cafeAId,
            dayOfWeek: prevDow,
            isClosed: false,
            openTimeLocal: new Date('1970-01-01T18:00:00.000Z'),
            closeTimeLocal: new Date('1970-01-01T02:00:00.000Z'),
          },
          {
            cafeId: cafeAId,
            dayOfWeek: targetDow,
            isClosed: true, // Current day is CLOSED, but 01:00 belongs to previous day's overnight hours!
            openTimeLocal: null,
            closeTimeLocal: null,
          },
        ],
      });

      const ok = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: {
          channel: 'PRE_ARRIVAL',
          arrivalWindowStart: target.toISOString(),
          items: [{ menuItemId: itemId, quantity: 1 }],
        },
      });
      expect(ok.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('4. unaccepted expired orders use ACCEPTANCE_TIMEOUT, NOT UNPAID_TIMEOUT', async () => {
    const app = await makeApp();
    try {
      const custCookie = await loginCustomer(app);
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);

      const del = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: custCookie },
        payload: {
          channel: 'DELIVERY',
          deliveryAddress: '101 Overnight Lane, Bhopal',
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

      await adminPrisma.order.update({
        where: { id: orderId },
        data: { confirmedAt: new Date(Date.now() - 11 * 60_000) },
      });

      await runUnacceptedOrderExpiry(prisma, new Date());

      const dbOrder = await adminPrisma.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(dbOrder.orderStatus).toBe('EXPIRED');
      expect(dbOrder.cancelRejectReason).toBe('ACCEPTANCE_TIMEOUT');
      expect(dbOrder.cancelRejectReason).not.toBe('UNPAID_TIMEOUT');
    } finally {
      await app.close();
    }
  });
});
