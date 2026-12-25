import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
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

describe('M2 — Cafes, UPI, Hours, Tables, Devices, Printers, Menu Versioning, Staff Invites & Permission Overrides', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);
  const sharedGstin = `23AAAAA${Math.floor(1000 + Math.random() * 8999)}A1Z5`;

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let cafeBSlug: string;

  const ownerAEmail = `m2-owner-a-${suffix}@test.local`;
  const ownerAPass = `OwnerA!${suffix}-pw`;
  const managerAEmail = `m2-mgr-a-${suffix}@test.local`;
  const managerAPass = `MgrA!${suffix}-pw`;
  const baristaAEmail = `m2-bar-a-${suffix}@test.local`;
  const baristaAPass = `BarA!${suffix}-pw`;
  const ownerBEmail = `m2-owner-b-${suffix}@test.local`;
  const ownerBPass = `OwnerB!${suffix}-pw`;

  let baristaAMembershipId: string;
  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (!testDbUrl || !testAdminDbUrl) {
      throw new Error('TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL must be set.');
    }
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m2-a-${suffix}`;
    cafeBSlug = `m2-b-${suffix}`;

    const cafeA = await adminPrisma.cafe.create({
      data: { slug: cafeASlug, name: 'M2 Cafe A', invoiceCafeCode: 'A7', gstin: sharedGstin },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: { slug: cafeBSlug, name: 'M2 Cafe B', invoiceCafeCode: 'A8', gstin: sharedGstin },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    const [pOA, pMA, pBA, pOB] = await Promise.all([
      hashPassword(ownerAPass),
      hashPassword(managerAPass),
      hashPassword(baristaAPass),
      hashPassword(ownerBPass),
    ]);

    const uOA = await adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'OA', passwordHash: pOA } });
    const uMA = await adminPrisma.user.create({ data: { email: managerAEmail, fullName: 'MA', passwordHash: pMA } });
    const uBA = await adminPrisma.user.create({ data: { email: baristaAEmail, fullName: 'BA', passwordHash: pBA } });
    const uOB = await adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'OB', passwordHash: pOB } });
    createdUserIds.push(uOA.id, uMA.id, uBA.id, uOB.id);

    await adminPrisma.cafeMembership.create({ data: { cafeId: cafeAId, userId: uOA.id, role: 'OWNER' } });
    await adminPrisma.cafeMembership.create({ data: { cafeId: cafeAId, userId: uMA.id, role: 'MANAGER' } });
    const mBA = await adminPrisma.cafeMembership.create({
      data: { cafeId: cafeAId, userId: uBA.id, role: 'BARISTA_STAFF' },
    });
    await adminPrisma.cafeMembership.create({ data: { cafeId: cafeBId, userId: uOB.id, role: 'OWNER' } });
    baristaAMembershipId = mBA.id;
  });

  afterAll(async () => {
    if (adminPrisma) {
      await adminPrisma.menuAvailabilityLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.menuItemModifierGroup.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.modifierOption.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.modifierGroup.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.menuItem.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.menuCategory.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.menuVersion.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.printer.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.device.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.cafeTable.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.cafeOperatingHours.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.cafeSettings.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.passwordResetToken.deleteMany({ where: { userId: { in: createdUserIds } } });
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
    return buildApp({
      logger: createLogger('silent'),
      prisma,
      allowedOrigins: [ORIGIN],
      cookieSecure: false,
      enableGlobalRateLimit: false,
      checkDatabaseReady: async () => true,
    });
  }

  async function login(app: Awaited<ReturnType<typeof makeApp>>, identifier: string, password: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ORIGIN },
      payload: { identifier, password },
    });
    expect(res.statusCode).toBe(200);
    return extractCookie(res.headers['set-cookie'], 'zip_staff');
  }

  it('Owner-only UPI update writes audit log diff; Manager and Barista get 403', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);
      const mgrA = await login(app, managerAEmail, managerAPass);
      const barA = await login(app, baristaAEmail, baristaAPass);

      for (const tok of [mgrA, barA]) {
        const res = await app.inject({
          method: 'PATCH',
          url: '/api/v1/staff/cafe/upi',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: tok },
          payload: { upiId: 'rogue@upi', upiPayeeName: 'Rogue' },
        });
        expect(res.statusCode).toBe(403);
      }

      const ok = await app.inject({
        method: 'PATCH',
        url: '/api/v1/staff/cafe/upi',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { upiId: 'cafea@okaxis', upiPayeeName: 'Cafe A Pvt Ltd' },
      });
      expect(ok.statusCode).toBe(200);

      const audit = await adminPrisma.auditLog.findFirst({
        where: { cafeId: cafeAId, action: 'cafe.upi_settings_updated' },
        orderBy: { id: 'desc' },
      });
      expect(audit).not.toBeNull();
      expect(JSON.stringify(audit!.metadataJson)).toContain('cafea@okaxis');
    } finally {
      await app.close();
    }
  });

  it('two cafes sharing one GSTIN cannot reuse the same 2-char invoice_cafe_code', async () => {
    await expect(
      adminPrisma.cafe.create({
        data: {
          slug: `m2-dup-gstin-${suffix}`,
          name: 'Dup Cafe',
          invoiceCafeCode: 'A7', // Same as Cafe A on same GSTIN!
          gstin: sharedGstin,
        },
      }),
    ).rejects.toThrow(/unique|P2002/i);
  });

  it('device_code validates ^[A-Z0-9]{2}$ and printers default to UNTESTED_FALLBACK', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);
      for (const badCode of ['ABC', 'd1', '1', 'D-']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/staff/devices',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { deviceCode: badCode, label: 'Bad', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
        });
        expect(res.statusCode).toBe(400);
      }

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { deviceCode: 'D1', label: 'Counter 1', deviceType: 'POS_COUNTER', osPlatform: 'windows' },
      });
      expect(devRes.statusCode).toBe(201);
      const devId = devRes.json().data.id as string;

      const prRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/printers',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {
          deviceId: devId,
          name: 'Bar KOT',
          printerRole: 'KOT',
          transport: 'LAN_TCP',
          connectionTarget: '192.168.1.50:9100',
        },
      });
      expect(prRes.statusCode).toBe(201);
      expect(prRes.json().data.supportStatus).toBe('UNTESTED_FALLBACK');
    } finally {
      await app.close();
    }
  });

  it('staff invite rejects passwords, gives token to new users, and NEVER gives token for existing cross-cafe account', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);

      // Cannot pass password on invite (Zod strict)
      const withPass = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/members',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { email: `bad-${suffix}@test.local`, fullName: 'Bad', role: 'BARISTA_STAFF', password: 'secret' },
      });
      expect(withPass.statusCode).toBe(400);

      // Brand-new staff gets one-time inviteToken
      const newEmail = `invited-new-${suffix}@test.local`;
      const newInv = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/members',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { email: newEmail, fullName: 'New Hire', role: 'BARISTA_STAFF' },
      });
      expect(newInv.statusCode).toBe(201);
      expect(newInv.json().data.existingAccount).toBe(false);
      expect(typeof newInv.json().data.inviteToken).toBe('string');
      createdUserIds.push(newInv.json().data.userId as string);

      // Inviting existing Cafe B owner MUST NOT generate any token or change their password!
      const existingInv = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/members',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { email: ownerBEmail, fullName: 'OB Copy', role: 'BARISTA_STAFF' },
      });
      expect(existingInv.statusCode).toBe(201);
      expect(existingInv.json().data.existingAccount).toBe(true);
      expect(existingInv.json().data.inviteToken).toBeNull();

      // Cafe B owner can still log in with their unchanged password
      await login(app, ownerBEmail, ownerBPass);
    } finally {
      await app.close();
    }
  });

  it('per-staff permission overrides work and CANNOT escalate Owner-only locked permissions', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);
      // Create a category + item to toggle availability
      const catRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Override Cat' },
      });
      const itemRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { categoryId: catRes.json().data.id, name: 'Espresso', basePricePaise: 12000 },
      });
      const itemId = itemRes.json().data.id as string;

      // Without override, Barista cannot toggle availability
      const barBefore = await login(app, baristaAEmail, baristaAPass);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/staff/menu/items/${itemId}/availability`,
            headers: { origin: ORIGIN },
            cookies: { zip_staff: barBefore },
            payload: { isAvailable: false },
          })
        ).statusCode,
      ).toBe(403);

      // Grant menu.availability.toggle AND attempt escalating cafe.upi.update (must stay blocked!)
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/members/${baristaAMembershipId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {
          permissionsJson: {
            'menu.availability.toggle': true,
            'cafe.upi.update': true,
          },
        },
      });

      const barAfter = await login(app, baristaAEmail, baristaAPass);
      const toggleOk = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/items/${itemId}/availability`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barAfter },
        payload: { isAvailable: false },
      });
      expect(toggleOk.statusCode).toBe(200);

      // Hard-locked Owner permission still returns 403!
      const upiBlocked = await app.inject({
        method: 'PATCH',
        url: '/api/v1/staff/cafe/upi',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: barAfter },
        payload: { upiId: 'hacked@upi', upiPayeeName: 'Hacked' },
      });
      expect(upiBlocked.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('public menu works without login, publishes immutable snapshots, and logs availability toggles', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);
      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Coffee' },
      });
      const grp = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/modifier-groups',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {
          name: 'Milk',
          minSelect: 1,
          maxSelect: 1,
          options: [{ name: 'Oat Milk', priceDeltaPaise: 5000 }],
        },
      });
      const item = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {
          categoryId: cat.json().data.id,
          name: 'Flat White',
          basePricePaise: 18000,
          modifierGroupIds: [grp.json().data.id],
        },
      });
      const itemId = item.json().data.id as string;

      const pub1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/publish',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
      });
      expect(pub1.statusCode).toBe(201);
      expect(pub1.json().data.versionNumber).toBe(1);

      // Change price AFTER publish -> v1 snapshot MUST stay immutable at 18000 paise!
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/items/${itemId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { basePricePaise: 21000 },
      });
      const v1 = await adminPrisma.menuVersion.findUnique({
        where: { id: pub1.json().data.id },
      });
      expect(JSON.stringify(v1!.snapshotJson)).toContain('18000');
      expect(JSON.stringify(v1!.snapshotJson)).not.toContain('21000');

      // Toggle availability logs row
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/items/${itemId}/availability`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { isAvailable: false },
      });
      const availLogs = await adminPrisma.menuAvailabilityLog.count({
        where: { cafeId: cafeAId, menuItemId: itemId },
      });
      expect(availLogs).toBeGreaterThanOrEqual(1);

      // Public browsing requires NO cookie and leaks zero secrets/staff info
      const pubMenu = await app.inject({
        method: 'GET',
        url: `/api/v1/public/${cafeASlug}/menu`,
      });
      expect(pubMenu.statusCode).toBe(200);
      expect(pubMenu.json().data.versionNumber).toBe(1);
      expect(pubMenu.json().data.liveAvailability[itemId]).toBe(false);
      expect(pubMenu.body).not.toContain(ownerAEmail);

      // Table QR public endpoint rejects wrong cafe slug
      const tbl = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { tableLabel: 'T10' },
      });
      const qrToken = tbl.json().data.qrToken as string;
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/public/${cafeASlug}/tables/${qrToken}`,
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/public/${cafeBSlug}/tables/${qrToken}`,
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('enforces cross-cafe isolation on EVERY new M2 endpoint', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);
      const ownerB = await login(app, ownerBEmail, ownerBPass);

      // Create Cafe B resources
      const tableB = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { tableLabel: 'TB1' },
      });
      const devB = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/devices',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { deviceCode: 'B1', label: 'B POS', deviceType: 'POS_COUNTER', osPlatform: 'android' },
      });
      const prB = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/printers',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { deviceId: devB.json().data.id, name: 'B Print', printerRole: 'KOT', transport: 'USB' },
      });
      const catB = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { name: 'B Cat' },
      });
      const itemB = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { categoryId: catB.json().data.id, name: 'B Tea', basePricePaise: 9000 },
      });

      // Owner A attempts to mutate/reference EVERY Cafe B resource -> MUST be 404!
      const attempts = [
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/tables/${tableB.json().data.id}/regenerate-qr`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/devices/${devB.json().data.id}/revoke`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
        }),
        app.inject({
          method: 'POST',
          url: '/api/v1/staff/printers',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { deviceId: devB.json().data.id, name: 'Cross', printerRole: 'KOT', transport: 'USB' },
        }),
        app.inject({
          method: 'PATCH',
          url: `/api/v1/staff/printers/${prB.json().data.id}`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { name: 'Stolen' },
        }),
        app.inject({
          method: 'PATCH',
          url: `/api/v1/staff/menu/categories/${catB.json().data.id}`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { name: 'Stolen' },
        }),
        app.inject({
          method: 'POST',
          url: '/api/v1/staff/menu/items',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { categoryId: catB.json().data.id, name: 'Cross Item', basePricePaise: 5000 },
        }),
        app.inject({
          method: 'PATCH',
          url: `/api/v1/staff/menu/items/${itemB.json().data.id}`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { basePricePaise: 100 },
        }),
        app.inject({
          method: 'PATCH',
          url: `/api/v1/staff/menu/items/${itemB.json().data.id}/availability`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { isAvailable: false },
        }),
      ];

      for (const res of await Promise.all(attempts)) {
        expect(res.statusCode).toBe(404);
      }

      // Cafe A lists must never contain Cafe B IDs
      const lists = await Promise.all([
        app.inject({ method: 'GET', url: '/api/v1/staff/tables', cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: '/api/v1/staff/devices', cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: '/api/v1/staff/printers', cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: '/api/v1/staff/menu/categories', cookies: { zip_staff: ownerA } }),
        app.inject({ method: 'GET', url: '/api/v1/staff/menu/items', cookies: { zip_staff: ownerA } }),
      ]);
      for (const r of lists) {
        expect(r.statusCode).toBe(200);
        expect(r.body).not.toContain(tableB.json().data.id);
        expect(r.body).not.toContain(devB.json().data.id);
        expect(r.body).not.toContain(prB.json().data.id);
        expect(r.body).not.toContain(catB.json().data.id);
        expect(r.body).not.toContain(itemB.json().data.id);
      }
    } finally {
      await app.close();
    }
  });
});
