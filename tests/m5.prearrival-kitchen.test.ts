import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { runCafeOfflineSweep } from '../src/modules/kitchen/kitchen.service.js';
import { runPreArrivalAutoPromote } from '../src/modules/orders/orders.service.js';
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

describe('M5 — Pre-Arrival Scheduling, Approaching Ping, Device Heartbeat & Kitchen Live SSE', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let deviceAId: string;
  let itemId: string;

  const ownerAEmail = `m5-owner-a-${suffix}@test.local`;
  const ownerAPass = `OwnerA!${suffix}-pw`;
  const ownerBEmail = `m5-owner-b-${suffix}@test.local`;
  const ownerBPass = `OwnerB!${suffix}-pw`;

  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];
  const deliveredOtps = new Map<string, string>();

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m5-a-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: { slug: cafeASlug, name: 'M5 Cafe A', invoiceCafeCode: 'K1', onlineStatus: 'ONLINE' },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: { slug: `m5-b-${suffix}`, name: 'M5 Cafe B', invoiceCafeCode: 'K2', onlineStatus: 'ONLINE' },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    await adminPrisma.cafeSettings.create({
      data: {
        cafeId: cafeAId,
        payAtPickupEnabled: true,
        offlineHeartbeatTimeoutSec: 60,
        prearrivalPrepBufferMin: 2,
      },
    });

    const [pOA, pOB] = await Promise.all([hashPassword(ownerAPass), hashPassword(ownerBPass)]);
    const uOA = await adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'OA', passwordHash: pOA } });
    const uOB = await adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'OB', passwordHash: pOB } });
    createdUserIds.push(uOA.id, uOB.id);

    await adminPrisma.cafeMembership.createMany({
      data: [
        { cafeId: cafeAId, userId: uOA.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeBId, userId: uOB.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    const app = await makeApp();
    try {
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);
      const dev = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceCode: 'K1', label: 'Kitchen Display 1', deviceType: 'KITCHEN_DISPLAY', osPlatform: 'android' },
      });
      deviceAId = dev.json().data.id as string;

      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { name: 'Brews' },
      });
      const item = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { categoryId: cat.json().data.id, name: 'Americano', basePricePaise: 14000, prepTimeMin: 5 },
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
    if (adminPrisma) {
      await adminPrisma.orderStatusEvent.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.preArrivalDetail.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.orderItemModifier.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.orderItem.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.order.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.menuAvailabilityLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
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

  async function loginStaff(app: Awaited<ReturnType<typeof makeApp>>, email: string, password: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier: email, password },
    });
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  async function createReturningCustomer(app: Awaited<ReturnType<typeof makeApp>>) {
    const phone = `+9195${Math.floor(10000000 + Math.random() * 89999999)}`;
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
      payload: { phone, otp, displayName: 'Regular Guest' },
    });
    const customerId = ver.json().data.customer.id as string;
    const cookie = extractCookie(ver.headers['set-cookie'], 'zip_customer');

    // Seed one completed+paid prior order so customer is treated as returning
    await adminPrisma.order.create({
      data: {
        cafeId: cafeAId,
        businessDate: new Date('2026-12-20T00:00:00.000Z'),
        orderNumber: `PR-${Math.floor(100 + Math.random() * 899)}`,
        channel: 'TAKEAWAY',
        orderStatus: 'COMPLETED',
        paymentStatus: 'PAID',
        customerId,
        idempotencyKey: randomUUID(),
        subtotalPaise: 14000,
        totalPaise: 14000,
        taxPricingModeSnapshot: 'INCLUSIVE',
        completedAt: new Date('2026-12-20T10:00:00.000Z'),
      },
    });
    return { customerId, cookie };
  }

  it('DB CHECK constraint rejects pre_arrival window of 4 minutes or 10 minutes', async () => {
    const start = new Date(Date.now() + 60 * 60_000);
    const dummyOrder = await adminPrisma.order.create({
      data: {
        cafeId: cafeAId,
        businessDate: new Date('2026-12-26T00:00:00.000Z'),
        orderNumber: `CK-${Math.floor(100 + Math.random() * 899)}`,
        channel: 'PRE_ARRIVAL',
        orderStatus: 'NOT_YET',
        paymentStatus: 'UNPAID',
        idempotencyKey: randomUUID(),
        subtotalPaise: 14000,
        totalPaise: 14000,
        taxPricingModeSnapshot: 'INCLUSIVE',
      },
    });

    for (const badMins of [4, 10]) {
      await expect(
        adminPrisma.preArrivalDetail.create({
          data: {
            orderId: dummyOrder.id,
            cafeId: cafeAId,
            arrivalWindowStart: start,
            arrivalWindowEnd: new Date(start.getTime() + badMins * 60_000),
            scheduledPrepAt: new Date(start.getTime() - 7 * 60_000),
          },
        }),
      ).rejects.toThrow(/pre_arrival_window_5min_chk|check constraint/i);
    }
  });

  it('auto-promote ticker moves NOT_YET -> PREPARING across simulated restart, and approaching ping does NOT change scheduledPrepAt and clears on READY', async () => {
    const app = await makeApp();
    try {
      const cust = await createReturningCustomer(app);
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);

      // Place pre-arrival order 60 min ahead -> ACK -> NOT_YET
      const arrivalStart = new Date(Date.now() + 60 * 60_000).toISOString();
      const created = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: {
          channel: 'PRE_ARRIVAL',
          arrivalWindowStart: arrivalStart,
          items: [{ menuItemId: itemId, quantity: 1 }],
        },
      });
      expect(created.statusCode).toBe(201);
      const orderId = created.json().data.orderId as string;
      const trackingToken = created.json().data.trackingToken as string;

      const ack = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceId: deviceAId },
      });
      expect(ack.json().data.orderStatus).toBe('NOT_YET');
      const originalPrepAt = ack.json().data.preArrival.scheduledPrepAt as string;

      // Send foreground "Approaching" ping -> isApproaching = true, scheduledPrepAt UNCHANGED!
      const ping = await app.inject({
        method: 'POST',
        url: `/api/v1/public/orders/${trackingToken}/approaching`,
        headers: { origin: ORIGIN },
        cookies: { zip_customer: cust.cookie },
        payload: { approxDistanceMeters: 350 },
      });
      expect(ping.statusCode).toBe(200);
      expect(ping.json().data.isApproaching).toBe(true);
      expect(ping.json().data.scheduledPrepAt).toBe(originalPrepAt);

      const padAfterPing = await adminPrisma.preArrivalDetail.findUniqueOrThrow({ where: { orderId } });
      expect(padAfterPing.isApproaching).toBe(true);
      expect(padAfterPing.approxDistanceMeters).toBe(350);
      expect(padAfterPing.lastLocationPingAt).not.toBeNull();
      expect(padAfterPing.scheduledPrepAt.toISOString()).toBe(originalPrepAt);

      // Push scheduledPrepAt into the past and run durable ticker (works even after restart!)
      await adminPrisma.preArrivalDetail.update({
        where: { orderId },
        data: { scheduledPrepAt: new Date(Date.now() - 10_000) },
      });
      const promoted = await runPreArrivalAutoPromote(prisma, new Date());
      expect(promoted).toBeGreaterThanOrEqual(1);

      const afterPromote = await adminPrisma.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(afterPromote.orderStatus).toBe('PREPARING');

      // Transition to READY -> clears approxDistanceMeters & lastLocationPingAt & isApproaching!
      const ready = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/ready`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
      });
      expect(ready.statusCode).toBe(200);

      const padAfterReady = await adminPrisma.preArrivalDetail.findUniqueOrThrow({ where: { orderId } });
      expect(padAfterReady.isApproaching).toBe(false);
      expect(padAfterReady.approxDistanceMeters).toBeNull();
      expect(padAfterReady.lastLocationPingAt).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('"I\'ve arrived" immediately promotes NOT_YET -> PREPARING and sets customer_arrived_at', async () => {
    const app = await makeApp();
    try {
      const cust = await createReturningCustomer(app);
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);

      const created = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: {
          channel: 'PRE_ARRIVAL',
          arrivalWindowStart: new Date(Date.now() + 90 * 60_000).toISOString(),
          items: [{ menuItemId: itemId, quantity: 1 }],
        },
      });
      const orderId = created.json().data.orderId as string;
      const trackingToken = created.json().data.trackingToken as string;

      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { deviceId: deviceAId },
      });

      const arrived = await app.inject({
        method: 'POST',
        url: `/api/v1/public/orders/${trackingToken}/arrived`,
        headers: { origin: ORIGIN },
        cookies: { zip_customer: cust.cookie },
      });
      expect(arrived.statusCode).toBe(200);
      expect(arrived.json().data.orderStatus).toBe('PREPARING');
      expect(arrived.json().data.preArrival.customerArrivedAt).not.toBeNull();
    } finally {
      await app.close();
    }
  });

  it('device heartbeat keeps cafe ONLINE; missing heartbeats flip cafe OFFLINE and pause online checkout', async () => {
    const app = await makeApp();
    try {
      const cust = await createReturningCustomer(app);
      const ownerCookie = await loginStaff(app, ownerAEmail, ownerAPass);

      // Heartbeat marks cafe ONLINE
      const hb = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/devices/${deviceAId}/heartbeat`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { lastMenuVersionSynced: 1, persistentStorageGranted: true },
      });
      expect(hb.statusCode).toBe(200);
      expect(hb.json().data.cafeOnlineStatus).toBe('ONLINE');

      // Backdate lastDeviceHeartbeatAt past 60s timeout
      await adminPrisma.cafe.update({
        where: { id: cafeAId },
        data: { lastDeviceHeartbeatAt: new Date(Date.now() - 90_000) },
      });

      const flipped = await runCafeOfflineSweep(prisma, new Date());
      expect(flipped).toBeGreaterThanOrEqual(1);

      // Public checkout is now paused (422 CAFE_OFFLINE)
      const paused = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(paused.statusCode).toBe(422);
      expect(paused.json().error.code).toBe('CAFE_OFFLINE');

      // Restoring heartbeat brings cafe back ONLINE
      const hb2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/devices/${deviceAId}/heartbeat`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
      });
      expect(hb2.statusCode).toBe(200);
      expect(hb2.json().data.cafeOnlineStatus).toBe('ONLINE');
    } finally {
      await app.close();
    }
  });

  it('kitchen snapshot + SSE Last-Event-ID catch-up delivers missed events without duplicates and isolates cafes', async () => {
    const app = await makeApp();
    try {
      const cust = await createReturningCustomer(app);
      const ownerA = await loginStaff(app, ownerAEmail, ownerAPass);
      const ownerB = await loginStaff(app, ownerBEmail, ownerBPass);

      const snapBefore = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/snapshot',
        cookies: { zip_staff: ownerA },
      });
      expect(snapBefore.statusCode).toBe(200);
      const startCursor = snapBefore.json().data.lastEventId as string;

      // Create an order -> ACK -> READY (3 status events emitted)
      const created = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust.cookie },
        payload: { channel: 'TAKEAWAY', items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      const orderId = created.json().data.orderId as string;
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/ack`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
      });
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/ready`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
      });

      // Reconnect SSE with Last-Event-ID = startCursor -> receives exact 3 missed events
      const sse1 = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/stream?once=1',
        headers: { 'last-event-id': startCursor },
        cookies: { zip_staff: ownerA },
      });
      expect(sse1.statusCode).toBe(200);
      const events1 = parseSseEvents(sse1.body);
      expect(events1).toHaveLength(3);
      expect(events1.map((e) => e.data.toStatus)).toEqual(['PENDING_ACK', 'PREPARING', 'READY']);

      // Reconnect again with the LAST received id -> ZERO duplicates!
      const lastId = events1[events1.length - 1]!.id;
      const sse2 = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/stream?once=1',
        headers: { 'last-event-id': lastId },
        cookies: { zip_staff: ownerA },
      });
      expect(parseSseEvents(sse2.body)).toHaveLength(0);

      // Cross-cafe isolation: Cafe B sees ZERO events from Cafe A!
      const sseB = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/kitchen/stream?once=1',
        headers: { 'last-event-id': startCursor },
        cookies: { zip_staff: ownerB },
      });
      expect(parseSseEvents(sseB.body)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
