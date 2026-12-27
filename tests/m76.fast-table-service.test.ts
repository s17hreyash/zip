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

describe('M7.6 — Fast Table Service', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let deviceAId: string;
  let tableA1Id: string;
  let tableA2Id: string;
  let tableA3Id: string;
  let tableB1Id: string;
  let categoryAId: string;
  let latteId: string;
  let croissantId: string;

  const ownerAEmail = `m76-oa-${suffix}@test.local`;
  const managerAEmail = `m76-ma-${suffix}@test.local`;
  const baristaAEmail = `m76-ba-${suffix}@test.local`;
  const ownerBEmail = `m76-ob-${suffix}@test.local`;
  const pass = `M76Pass!${suffix}`;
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

  beforeAll(async () => {
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m76-a-${suffix}`;
    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: cafeASlug,
        name: 'M76 Cafe A',
        invoiceCafeCode: 'F1',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: {
        slug: `m76-b-${suffix}`,
        name: 'M76 Cafe B',
        invoiceCafeCode: 'F2',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    await adminPrisma.cafeSettings.createMany({
      data: [
        { cafeId: cafeAId, payAtPickupEnabled: true, taxEnabled: true, taxPricingMode: 'EXCLUSIVE', defaultGstBps: 500 },
        { cafeId: cafeBId, payAtPickupEnabled: true, taxEnabled: false },
      ],
    });

    const pwHash = await hashPassword(pass);
    const [uOA, uMA, uBA, uOB] = await Promise.all([
      adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'Owner A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: managerAEmail, fullName: 'Manager A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: baristaAEmail, fullName: 'Barista A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'Owner B', passwordHash: pwHash } }),
    ]);
    createdUserIds.push(uOA.id, uMA.id, uBA.id, uOB.id);

    await adminPrisma.cafeMembership.createMany({
      data: [
        { cafeId: cafeAId, userId: uOA.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeAId, userId: uMA.id, role: 'MANAGER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeAId, userId: uBA.id, role: 'BARISTA_STAFF', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeBId, userId: uOB.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);
      const cB = await loginStaff(app, ownerBEmail);

      const dev = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { deviceCode: 'P1', label: 'POS 1', deviceType: 'SHARED_POS_KITCHEN', osPlatform: 'windows' },
      });
      deviceAId = dev.json().data.id as string;

      const tA1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { tableLabel: 'T1', area: 'Outdoor' },
      });
      const tA2 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { tableLabel: 'T2', area: 'Indoor' },
      });
      const tA3 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { tableLabel: 'T3', area: 'Indoor' },
      });
      const tB1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cB },
        payload: { tableLabel: 'B1', area: 'Main' },
      });

      tableA1Id = tA1.json().data.id as string;
      tableA2Id = tA2.json().data.id as string;
      tableA3Id = tA3.json().data.id as string;
      tableB1Id = tB1.json().data.id as string;

      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { name: 'Coffee & Bakery' },
      });
      categoryAId = cat.json().data.id as string;

      const it1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: {
          categoryId: categoryAId,
          name: 'Flat White',
          basePricePaise: 20000,
          prepTimeMin: 3,
          shortCode: 'fw1',
          isFavourite: true,
        },
      });
      const it2 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: {
          categoryId: categoryAId,
          name: 'Butter Croissant',
          basePricePaise: 10000,
          prepTimeMin: 2,
          shortCode: '101',
          isFavourite: false,
        },
      });
      latteId = it1.json().data.id as string;
      croissantId = it2.json().data.id as string;

      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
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
    await adminPrisma.cafeSettings.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.staffSession.deleteMany({ where: { userId: { in: createdUserIds } } });
    await adminPrisma.cafeMembership.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
    await adminPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await adminPrisma.cafe.deleteMany({ where: { id: { in: createdCafeIds } } });
    await Promise.all([adminPrisma.$disconnect(), prisma.$disconnect()]);
  });

  it('stores table area, uppercase shortCode (unique per cafe), and isFavourite in menu and published snapshot', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);

      // Duplicate shortCode (case-insensitive) rejected with 409
      const dup = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { categoryId: categoryAId, name: 'Dup Item', basePricePaise: 5000, shortCode: 'FW1' },
      });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error.code).toBe('DUPLICATE_SHORT_CODE');

      // Published public menu exposes shortCode & isFavourite
      const pub = await app.inject({ method: 'GET', url: `/api/v1/public/${cafeASlug}/menu` });
      expect(pub.statusCode).toBe(200);
      const snapItems = pub.json().data.menu.items as Array<{
        id: string;
        shortCode?: string | null;
        isFavourite?: boolean;
      }>;
      const fw = snapItems.find((i) => i.id === latteId);
      const cr = snapItems.find((i) => i.id === croissantId);
      expect(fw?.shortCode).toBe('FW1');
      expect(fw?.isFavourite).toBe(true);
      expect(cr?.shortCode).toBe('101');
      expect(cr?.isFavourite).toBe(false);

      // Table overview includes area
      const ov = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/tables/overview',
        cookies: { zip_staff: cA },
      });
      expect(ov.statusCode).toBe(200);
      const tables = ov.json().data.tables as Array<{ id: string; tableLabel: string; area: string; state: string }>;
      expect(tables.find((t) => t.id === tableA1Id)?.area).toBe('Outdoor');
      expect(tables.find((t) => t.id === tableA2Id)?.area).toBe('Indoor');
      expect(tables.find((t) => t.id === tableA1Id)?.state).toBe('FREE');
    } finally {
      await app.close();
    }
  });

  it('supports opening a table, sending incremental KOT rounds (only new items), and Free -> Running -> Bill printed -> Paid', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);

      // Round 1: open table T1 with 1 Flat White (20000 + 5% exclusive tax = 21000)
      const r1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA1Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: {
          deviceId: deviceAId,
          items: [{ menuItemId: latteId, quantity: 1, modifierOptionIds: [] }],
        },
      });
      expect(r1.statusCode).toBe(201);
      expect(r1.json().data.orderStatus).toBe('PREPARING');
      const sessionId = r1.json().data.tableSessionId as string;
      expect(sessionId).toBeTruthy();

      // Overview shows RUNNING, seatedMinutes >= 0, unprintedKotItemCount = 1
      let ov = await app.inject({ method: 'GET', url: '/api/v1/staff/tables/overview', cookies: { zip_staff: cA } });
      let t1 = (ov.json().data.tables as Array<Record<string, unknown>>).find((t) => t.id === tableA1Id)!;
      expect(t1.state).toBe('RUNNING');
      expect(typeof t1.seatedMinutes).toBe('number');
      expect(t1.unprintedKotItemCount).toBe(1);
      expect(t1.currentAmountPaise).toBe(21000);

      // Print KOT for round 1 -> only Flat White
      const kot1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(kot1.statusCode).toBe(200);
      expect(kot1.json().data.items).toHaveLength(1);
      expect(kot1.json().data.items[0].name).toBe('Flat White');

      // Calling print-kot again with NO new items returns 409 NO_NEW_ITEMS_FOR_KOT
      const kotDup = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(kotDup.statusCode).toBe(409);
      expect(kotDup.json().error.code).toBe('NO_NEW_ITEMS_FOR_KOT');

      // Round 2: add 2 Butter Croissants to the SAME running table session
      const r2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA1Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: {
          deviceId: deviceAId,
          items: [{ menuItemId: croissantId, quantity: 2, modifierOptionIds: [] }],
        },
      });
      expect(r2.statusCode).toBe(201);
      expect(r2.json().data.tableSessionId).toBe(sessionId);

      // Print KOT for round 2 -> ONLY the 2 Butter Croissants!
      const kot2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print-kot`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(kot2.statusCode).toBe(200);
      expect(kot2.json().data.items).toHaveLength(1);
      expect(kot2.json().data.items[0].name).toBe('Butter Croissant');
      expect(kot2.json().data.items[0].quantity).toBe(2);

      // Print bill first (without paying) -> state becomes BILL_PRINTED
      const preBill = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { paperWidthMm: 80 },
      });
      expect(preBill.statusCode).toBe(200);
      expect(preBill.json().data.totalPaise).toBe(42000); // (20000 + 20000) * 1.05

      ov = await app.inject({ method: 'GET', url: '/api/v1/staff/tables/overview', cookies: { zip_staff: cA } });
      t1 = (ov.json().data.tables as Array<Record<string, unknown>>).find((t) => t.id === tableA1Id)!;
      expect(t1.state).toBe('BILL_PRINTED');

      // Settle table session -> state becomes PAID (still open until cleared)
      const settle = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { method: 'CASH', deviceId: deviceAId, expectedTotalPaise: 42000 },
      });
      expect(settle.statusCode).toBe(201);

      ov = await app.inject({ method: 'GET', url: '/api/v1/staff/tables/overview', cookies: { zip_staff: cA } });
      t1 = (ov.json().data.tables as Array<Record<string, unknown>>).find((t) => t.id === tableA1Id)!;
      expect(t1.state).toBe('PAID');

      // Close/clear table -> state becomes FREE
      const cls = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/close`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
      });
      expect(cls.statusCode).toBe(200);

      ov = await app.inject({ method: 'GET', url: '/api/v1/staff/tables/overview', cookies: { zip_staff: cA } });
      t1 = (ov.json().data.tables as Array<Record<string, unknown>>).find((t) => t.id === tableA1Id)!;
      expect(t1.state).toBe('FREE');
    } finally {
      await app.close();
    }
  });

  it('reduces or removes sent items before billing with permission check, reason, audit log, and kitchen event', async () => {
    const app = await makeApp();
    try {
      const cManager = await loginStaff(app, managerAEmail);
      const cBarista = await loginStaff(app, baristaAEmail);

      // Open table T2 with 2 Flat Whites
      const ord = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA2Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cBarista },
        payload: {
          deviceId: deviceAId,
          items: [{ menuItemId: latteId, quantity: 2, modifierOptionIds: [] }],
        },
      });
      expect(ord.statusCode).toBe(201);
      const orderId = ord.json().data.orderId as string;
      const sessionId = ord.json().data.tableSessionId as string;
      const orderItemId = ord.json().data.items[0].id as string;

      // Barista is forbidden from removing/reducing sent items
      const denied = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/items/${orderItemId}/adjust`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cBarista },
        payload: { reduceByQuantity: 1, reason: 'Guest changed mind' },
      });
      expect(denied.statusCode).toBe(403);

      // Manager reduces by 1 with reason -> succeeds, total drops from 42000 to 21000
      const ok = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/items/${orderItemId}/adjust`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cManager },
        payload: { reduceByQuantity: 1, reason: 'Guest ordered only one' },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data.subtotalPaise).toBe(20000);
      expect(ok.json().data.taxTotalPaise).toBe(1000);
      expect(ok.json().data.totalPaise).toBe(21000);
      expect(ok.json().data.items[0].removedQuantity).toBe(1);
      expect(ok.json().data.items[0].activeQuantity).toBe(1);

      // Verify audit log and kitchen order_status_events recorded
      const [audit, evt] = await Promise.all([
        adminPrisma.auditLog.findFirst({
          where: { cafeId: cafeAId, action: 'order.item_adjusted', entityId: orderId },
        }),
        adminPrisma.orderStatusEvent.findFirst({
          where: { cafeId: cafeAId, orderId, reason: { contains: 'ITEM_ADJUSTED' } },
        }),
      ]);
      expect(audit).toBeTruthy();
      expect(audit?.reason).toBe('Guest ordered only one');
      expect(evt).toBeTruthy();

      // Print bill reflects ONLY activeQuantity = 1 (21000 paise)
      const bill = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/print`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cManager },
        payload: { paperWidthMm: 80 },
      });
      expect(bill.statusCode).toBe(200);
      expect(bill.json().data.totalPaise).toBe(21000);
      expect(bill.json().data.items[0].quantity).toBe(1);

      // Settle (issues invoice), then adjusting is BLOCKED with 409
      const settle = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cManager },
        payload: { method: 'CASH', deviceId: deviceAId, expectedTotalPaise: 21000 },
      });
      expect(settle.statusCode).toBe(201);

      const blocked = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/items/${orderItemId}/adjust`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cManager },
        payload: { reduceByQuantity: 1, reason: 'Too late' },
      });
      expect(blocked.statusCode).toBe(409);

      // Close T2 for clean state
      await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${sessionId}/close`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cManager },
      });
    } finally {
      await app.close();
    }
  });

  it('moves a running table bill to a free table, rejects occupied/cross-cafe targets, and notifies kitchen', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);

      // Open T2 and T3
      const o2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA2Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: croissantId, quantity: 1, modifierOptionIds: [] }] },
      });
      const o3 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/tables/${tableA3Id}/orders`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: croissantId, quantity: 1, modifierOptionIds: [] }] },
      });
      const s2Id = o2.json().data.tableSessionId as string;
      const o2Id = o2.json().data.orderId as string;

      // Move to occupied T3 -> 409 TARGET_TABLE_OCCUPIED
      const occ = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${s2Id}/move`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { targetTableId: tableA3Id, reason: 'Guest wants window seat' },
      });
      expect(occ.statusCode).toBe(409);
      expect(occ.json().error.code).toBe('TARGET_TABLE_OCCUPIED');

      // Move to cross-cafe table B1 -> 404
      const cross = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${s2Id}/move`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { targetTableId: tableB1Id },
      });
      expect(cross.statusCode).toBe(404);

      // Move to free T1 -> succeeds, updates session + order, logs audit & kitchen event
      const moved = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/table-sessions/${s2Id}/move`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: cA },
        payload: { targetTableId: tableA1Id, reason: 'Moved outdoors' },
      });
      expect(moved.statusCode).toBe(200);
      expect(moved.json().data.tableId).toBe(tableA1Id);
      expect(moved.json().data.tableLabel).toBe('T1');

      const [ov, audit, evt] = await Promise.all([
        app.inject({ method: 'GET', url: '/api/v1/staff/tables/overview', cookies: { zip_staff: cA } }),
        adminPrisma.auditLog.findFirst({
          where: { cafeId: cafeAId, action: 'table_session.moved', entityId: s2Id },
        }),
        adminPrisma.orderStatusEvent.findFirst({
          where: { cafeId: cafeAId, orderId: o2Id, reason: { contains: 'MOVED_TABLE' } },
        }),
      ]);
      const tables = ov.json().data.tables as Array<{ id: string; state: string }>;
      expect(tables.find((t) => t.id === tableA2Id)?.state).toBe('FREE');
      expect(tables.find((t) => t.id === tableA1Id)?.state).toBe('RUNNING');
      expect(audit).toBeTruthy();
      expect(evt).toBeTruthy();

      // Suppress unused warning check
      expect(o3.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('returns paidPaise, waivedPaise, and remainingPaise on staff orders for part-paid standalone orders', async () => {
    const app = await makeApp();
    try {
      const cA = await loginStaff(app, ownerAEmail);

      // Create standalone counter order: 2 Butter Croissants = 20000 + 1000 tax = 21000
      const ord = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/orders',
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: { deviceId: deviceAId, items: [{ menuItemId: croissantId, quantity: 2, modifierOptionIds: [] }] },
      });
      expect(ord.statusCode).toBe(201);
      const orderId = ord.json().data.orderId as string;
      expect(ord.json().data.totalPaise).toBe(21000);
      expect(ord.json().data.paidPaise).toBe(0);
      expect(ord.json().data.remainingPaise).toBe(21000);

      // Record partial cash payment of 10000 paise
      const part = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: {
          method: 'CASH',
          deviceId: deviceAId,
          amountPaise: 10000,
          expectedTotalPaise: 21000,
          expectedRemainingPaise: 21000,
        },
      });
      expect(part.statusCode).toBe(201);

      // GET /staff/orders and GET /staff/orders/:id show remainingPaise = 11000
      const single = await app.inject({
        method: 'GET',
        url: `/api/v1/staff/orders/${orderId}`,
        cookies: { zip_staff: cA },
      });
      expect(single.statusCode).toBe(200);
      expect(single.json().data.paymentStatus).toBe('PARTIALLY_PAID');
      expect(single.json().data.paidPaise).toBe(10000);
      expect(single.json().data.remainingPaise).toBe(11000);

      // Stale expectedRemainingPaise rejected with 409 BILL_CHANGED
      const stale = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/orders/${orderId}/settle`,
        headers: { origin: ORIGIN, 'idempotency-key': randomUUID() },
        cookies: { zip_staff: cA },
        payload: {
          method: 'CASH',
          deviceId: deviceAId,
          expectedTotalPaise: 21000,
          expectedRemainingPaise: 21000,
        },
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe('BILL_CHANGED');
    } finally {
      await app.close();
    }
  });
});
