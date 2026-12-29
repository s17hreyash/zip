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

describe('Manual Testing Fixes — DINE_IN Channel & Physical-Only Staff Devices', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeNoDevId: string;
  let cafeNoDevSlug: string;
  let virtualDeviceAId: string;
  let physicalDeviceAId: string;
  let table1Id: string;
  let table1Qr: string;
  let table2Id: string;
  let itemId: string;
  let noDevItemId: string;

  const ownerAEmail = `manfix-oa-${suffix}@test.local`;
  const ownerNoDevEmail = `manfix-nd-${suffix}@test.local`;
  const pass = `ManFix!${suffix}`;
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

  async function loginCustomer(app: Awaited<ReturnType<typeof makeApp>>, slug: string) {
    const phone = `+9193${Math.floor(10000000 + Math.random() * 89999999)}`;
    await app.inject({
      method: 'POST',
      url: `/api/v1/public/${slug}/auth/otp/request`,
      headers: { origin: ORIGIN },
      payload: { phone },
    });
    const otp = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/dev/last-otp?cafeSlug=${slug}&phone=${encodeURIComponent(phone)}`,
      })
    ).json().data.otpCode as string;
    const ver = await app.inject({
      method: 'POST',
      url: `/api/v1/public/${slug}/auth/otp/verify`,
      headers: { origin: ORIGIN },
      payload: { phone, otp, displayName: 'QR Diner' },
    });
    return extractCookie(ver.headers['set-cookie'], 'zip_customer');
  }

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `manfix-a-${suffix}`;
    cafeNoDevSlug = `manfix-nd-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: { slug: cafeASlug, name: 'ManFix Cafe A', invoiceCafeCode: 'X1', timezone: 'Asia/Kolkata', onlineStatus: 'ONLINE' },
    });
    const cafeNoDev = await adminPrisma.cafe.create({
      data: { slug: cafeNoDevSlug, name: 'ManFix NoDev', invoiceCafeCode: 'X2', timezone: 'Asia/Kolkata', onlineStatus: 'ONLINE' },
    });
    cafeAId = cafeA.id;
    cafeNoDevId = cafeNoDev.id;
    createdCafeIds.push(cafeAId, cafeNoDevId);

    await adminPrisma.cafeSettings.createMany({
      data: [
        { cafeId: cafeAId, payAtPickupEnabled: true, taxEnabled: false },
        { cafeId: cafeNoDevId, payAtPickupEnabled: true, taxEnabled: false },
      ],
    });

    // Seed virtual WB device FIRST (mimicking setup:cafe)
    const vA = await adminPrisma.device.create({
      data: {
        cafeId: cafeAId,
        deviceCode: 'WB',
        label: 'Web Orders',
        deviceType: 'SHARED_POS_KITCHEN',
        osPlatform: 'web',
        isVirtualOnline: true,
      },
    });
    virtualDeviceAId = vA.id;
    await adminPrisma.device.create({
      data: {
        cafeId: cafeNoDevId,
        deviceCode: 'WB',
        label: 'Web Orders',
        deviceType: 'SHARED_POS_KITCHEN',
        osPlatform: 'web',
        isVirtualOnline: true,
      },
    });

    const pwHash = await hashPassword(pass);
    const [uOA, uND] = await Promise.all([
      adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'Owner', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: ownerNoDevEmail, fullName: 'Owner', passwordHash: pwHash } }),
    ]);
    createdUserIds.push(uOA.id, uND.id);
    await adminPrisma.cafeMembership.createMany({
      data: [
        { cafeId: cafeAId, userId: uOA.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeNoDevId, userId: uND.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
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
        payload: { deviceCode: 'P1', label: 'Counter 1', deviceType: 'SHARED_POS_KITCHEN', osPlatform: 'windows' },
      });
      physicalDeviceAId = dev.json().data.id as string;

      const t1 = await app.inject({ method: 'POST', url: '/api/v1/staff/tables', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { tableLabel: 'T1', area: 'Main' } });
      const t2 = await app.inject({ method: 'POST', url: '/api/v1/staff/tables', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { tableLabel: 'T2', area: 'Main' } });
      table1Id = t1.json().data.id as string;
      table1Qr = t1.json().data.qrToken as string;
      table2Id = t2.json().data.id as string;

      const cat = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/categories', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { name: 'Coffee' } });
      const it = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/items', headers: { origin: ORIGIN }, cookies: { zip_staff: cA }, payload: { categoryId: cat.json().data.id, name: 'Latte', basePricePaise: 15000, prepTimeMin: 3 } });
      itemId = it.json().data.id as string;
      await app.inject({ method: 'POST', url: '/api/v1/staff/menu/publish', headers: { origin: ORIGIN }, cookies: { zip_staff: cA } });

      // Cafe with ONLY virtual WB device
      const cND = await loginStaff(app, ownerNoDevEmail);
      const ndCat = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/categories', headers: { origin: ORIGIN }, cookies: { zip_staff: cND }, payload: { name: 'Coffee' } });
      const ndIt = await app.inject({ method: 'POST', url: '/api/v1/staff/menu/items', headers: { origin: ORIGIN }, cookies: { zip_staff: cND }, payload: { categoryId: ndCat.json().data.id, name: 'Tea', basePricePaise: 5000, prepTimeMin: 2 } });
      noDevItemId = ndIt.json().data.id as string;
      await app.inject({ method: 'POST', url: '/api/v1/staff/menu/publish', headers: { origin: ORIGIN }, cookies: { zip_staff: cND } });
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

  it('1. staff table orders use DINE_IN while customer QR orders stay TABLE_QR; KOT/receipt prints reflect real channel', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);
      const cust = await loginCustomer(app, cafeASlug);

      // Staff creates table order on T2 -> MUST be DINE_IN
      const staffTblOrd = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${table2Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: physicalDeviceAId, items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(staffTblOrd.statusCode).toBe(201);
      expect(staffTblOrd.json().data.channel).toBe('DINE_IN');
      const s2Id = staffTblOrd.json().data.tableSessionId as string;

      // KOT, reprint-last-kot, and receipt for staff DINE_IN session report DINE_IN
      const kot = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${s2Id}/print-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(kot.statusCode).toBe(200);
      expect(kot.json().data.channel).toBe('DINE_IN');

      const reprint = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${s2Id}/reprint-last-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(reprint.statusCode).toBe(200);
      expect(reprint.json().data.channel).toBe('DINE_IN');

      const bill = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${s2Id}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(bill.statusCode).toBe(200);
      expect(bill.json().data.channel).toBe('DINE_IN');

      // Customer QR order on T1 -> MUST remain TABLE_QR
      const qrOrd = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_customer: cust },
        payload: { channel: 'TABLE_QR', tableQrToken: table1Qr, items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(qrOrd.statusCode).toBe(201);
      expect(qrOrd.json().data.channel).toBe('TABLE_QR');

      const qrRow = await adminPrisma.order.findUniqueOrThrow({ where: { id: qrOrd.json().data.orderId } });
      expect(qrRow.originDeviceId).toBe(virtualDeviceAId); // customer web order still uses WB!

      const qrBill = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${qrRow.tableSessionId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(qrBill.statusCode).toBe(200);
      expect(qrBill.json().data.channel).toBe('TABLE_QR');

      expect(table1Id).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('2. staff device list hides virtual WB device; server blocks virtual device on staff orders and defaults omitted deviceId to physical device', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);
      const cND = await loginStaff(app, ownerNoDevEmail);

      // GET /api/v1/staff/devices returns ONLY physical devices (never WB)
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/devices',
        cookies: { zip_staff: cA },
      });
      expect(listRes.statusCode).toBe(200);
      const devs = listRes.json().data.devices as Array<{ id: string; deviceCode: string; isVirtualOnline: boolean }>;
      expect(devs.every((d) => !d.isVirtualOnline)).toBe(true);
      expect(devs.some((d) => d.id === virtualDeviceAId)).toBe(false);
      expect(devs.some((d) => d.id === physicalDeviceAId)).toBe(true);

      // Explicit virtual device ID on staff counter order -> rejected 400
      const badCounter = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: virtualDeviceAId, items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(badCounter.statusCode).toBe(400);
      expect(badCounter.json().error.code).toBe('VIRTUAL_DEVICE_NOT_ALLOWED');

      // Explicit virtual device ID on staff table order -> rejected 400
      const badTable = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${table2Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: virtualDeviceAId, items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(badTable.statusCode).toBe(400);
      expect(badTable.json().error.code).toBe('VIRTUAL_DEVICE_NOT_ALLOWED');

      // Omitting deviceId when physical device exists uses P1 (never WB!)
      const autoCounter = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { items: [{ menuItemId: itemId, quantity: 1 }] },
      });
      expect(autoCounter.statusCode).toBe(201);
      const autoRow = await adminPrisma.order.findUniqueOrThrow({ where: { id: autoCounter.json().data.orderId } });
      expect(autoRow.originDeviceId).toBe(physicalDeviceAId);

      // Cafe with NO physical device cannot create staff order (never falls back to WB)
      const noDevRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cND },
        payload: { items: [{ menuItemId: noDevItemId, quantity: 1 }] },
      });
      expect(noDevRes.statusCode).toBe(422);
      expect(noDevRes.json().error.code).toBe('NO_PHYSICAL_DEVICE');
    } finally {
      await app.close();
    }
  });
});
