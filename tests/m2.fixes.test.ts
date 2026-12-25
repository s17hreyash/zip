import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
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

function findPsql(): string {
  const winPath = 'C:\\Program Files\\PostgreSQL\\16\\bin\\psql.exe';
  if (existsSync(winPath)) return winPath;
  return 'psql';
}

function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const hit = list.find((c) => c.startsWith(`${name}=`));
  return hit ? (hit.slice(name.length + 1).split(';')[0] ?? '') : '';
}

describe('Part A — M2 Review Findings (Regression Suite)', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeBId: string;
  let ownerAId: string;
  let ownerBId: string;

  const ownerAEmail = `m2f-owner-a-${suffix}@test.local`;
  const ownerAPass = `OwnerA!${suffix}-pw`;
  const ownerBEmail = `m2f-owner-b-${suffix}@test.local`;
  const ownerBPass = `OwnerB!${suffix}-pw`;

  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (!testDbUrl || !testAdminDbUrl) {
      throw new Error('TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL must be set.');
    }
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    const cafeA = await adminPrisma.cafe.create({
      data: { slug: `m2f-a-${suffix}`, name: 'M2F Cafe A', invoiceCafeCode: 'F1' },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: { slug: `m2f-b-${suffix}`, name: 'M2F Cafe B', invoiceCafeCode: 'F2' },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    const [pOA, pOB] = await Promise.all([hashPassword(ownerAPass), hashPassword(ownerBPass)]);
    const uOA = await adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'OA', passwordHash: pOA } });
    const uOB = await adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'OB', passwordHash: pOB } });
    ownerAId = uOA.id;
    ownerBId = uOB.id;
    createdUserIds.push(ownerAId, ownerBId);

    await adminPrisma.cafeMembership.create({ data: { cafeId: cafeAId, userId: ownerAId, role: 'OWNER' } });
    await adminPrisma.cafeMembership.create({ data: { cafeId: cafeBId, userId: ownerBId, role: 'OWNER' } });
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

  async function makeApp(opts?: { enableGlobalRateLimit?: boolean }) {
    return buildApp({
      logger: createLogger('silent'),
      prisma,
      allowedOrigins: [ORIGIN],
      cookieSecure: false,
      enableGlobalRateLimit: opts?.enableGlobalRateLimit ?? false,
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

  it('1. setup_app_role.sql runs cleanly and repeatably via psql on an empty database', async () => {
    const tempDbName = `zip_empty_role_test_${suffix.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
    const adminUrl = new URL(testAdminDbUrl);
    const appUrl = new URL(testDbUrl);
    const tempDbUrl = new URL(testAdminDbUrl);
    tempDbUrl.pathname = `/${tempDbName}`;
    // Remove prisma ?schema= parameter so psql accepts the connection URI cleanly.
    tempDbUrl.search = '';

    // Reuse zip_app's current password in memory without ever printing or logging it.
    const currentAppPassword = decodeURIComponent(appUrl.password);
    const psqlBin = findPsql();
    const scriptPath = resolve('prisma/sql/setup_app_role.sql');

    await adminPrisma.$executeRawUnsafe(`CREATE DATABASE "${tempDbName}"`);
    try {
      const runOnce = () => {
        try {
          execFileSync(
            psqlBin,
            [
              '-v',
              'ON_ERROR_STOP=1',
              '-v',
              `app_password=${currentAppPassword}`,
              '-d',
              tempDbUrl.toString(),
              '-f',
              scriptPath,
            ],
            {
              env: {
                ...process.env,
                PGPASSWORD: decodeURIComponent(adminUrl.password),
              },
              encoding: 'utf8',
              stdio: 'pipe',
            },
          );
        } catch (err) {
          const stderr =
            err && typeof err === 'object' && 'stderr' in err ? String(err.stderr) : 'psql failed';
          // Scrub secrets so passwords never appear in test logs on failure.
          const safe = stderr
            .replaceAll(currentAppPassword, '[REDACTED]')
            .replaceAll(decodeURIComponent(adminUrl.password), '[REDACTED]');
          throw new Error(`setup_app_role.sql failed: ${safe}`);
        }
      };

      // Must succeed on a completely empty DB, AND be repeatable when run a second time.
      expect(() => runOnce()).not.toThrow();
      expect(() => runOnce()).not.toThrow();
    } finally {
      await adminPrisma.$executeRawUnsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${tempDbName}' AND pid <> pg_backend_pid()`,
      );
      await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    }
  });

  it('2a. random forged cookies and x-device-id headers CANNOT bypass global rate limiting', async () => {
    const app = await makeApp({ enableGlobalRateLimit: true });
    try {
      let saw429 = false;
      for (let i = 0; i < 125; i++) {
        const res = await app.inject({
          method: 'GET',
          url: '/health/live',
          remoteAddress: '10.99.0.10',
          cookies: { zip_staff: `fake-random-cookie-${i}-${randomUUID()}` },
          headers: { 'x-device-id': `fake-device-${i}-${randomUUID()}` },
        });
        if (res.statusCode === 429) {
          saw429 = true;
          break;
        }
      }
      expect(saw429).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('2b. verified active staff session gets its own rate-limit bucket separate from IP floods', async () => {
    const app = await makeApp({ enableGlobalRateLimit: true });
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);
      // Exhaust the IP bucket from 10.99.0.20 using unverified traffic
      for (let i = 0; i < 125; i++) {
        await app.inject({
          method: 'GET',
          url: '/health/live',
          remoteAddress: '10.99.0.20',
          headers: { 'x-device-id': randomUUID() },
        });
      }

      // Unauthenticated request from same IP is now rate-limited
      const unauthBlocked = await app.inject({
        method: 'GET',
        url: '/health/live',
        remoteAddress: '10.99.0.20',
      });
      expect(unauthBlocked.statusCode).toBe(429);

      // Real verified staff session on the same shared cafe Wi-Fi IP still succeeds!
      const verifiedOk = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/me',
        remoteAddress: '10.99.0.20',
        cookies: { zip_staff: ownerA },
      });
      expect(verifiedOk.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('2c. login enforces a per-IP ceiling across all accounts', async () => {
    const app = await makeApp({ enableGlobalRateLimit: false });
    try {
      let saw429 = false;
      for (let i = 0; i < 70; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/staff/login',
          remoteAddress: '10.99.0.30',
          headers: { origin: ORIGIN },
          payload: { identifier: `spray-${i}@test.local`, password: 'wrong-password' },
        });
        if (res.statusCode === 429) {
          saw429 = true;
          break;
        }
      }
      expect(saw429).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('3. inviting an existing user creates a PENDING membership with NO access until accepted, and does NOT block password reset elsewhere', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);
      const ownerB = await login(app, ownerBEmail, ownerBPass);

      const inv = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/members',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { email: ownerBEmail, fullName: 'OB Invite', role: 'BARISTA_STAFF' },
      });
      expect(inv.statusCode).toBe(201);
      const inviteData = inv.json().data;
      expect(inviteData.existingAccount).toBe(true);
      expect(inviteData.status).toBe('PENDING');
      expect(inviteData.inviteToken).toBeNull();

      // Owner B MUST NOT have access to Cafe A yet
      const switchDenied = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/switch-cafe',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { cafeId: cafeAId },
      });
      expect(switchDenied.statusCode).toBe(403);

      // Owner A cannot unilaterally activate a PENDING invite via PATCH
      const forceActivate = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/members/${inviteData.membershipId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { isActive: true },
      });
      expect(forceActivate.statusCode).toBe(409);

      // Pending invite in Cafe A MUST NOT trigger multi-cafe reset block in Cafe B
      const resetIssued = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/members/${ownerBId}/password-reset-token`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
      });
      expect(resetIssued.statusCode).toBe(201);

      // Owner B sees pending invitation and accepts it
      const listInv = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/invitations',
        cookies: { zip_staff: ownerB },
      });
      expect(listInv.statusCode).toBe(200);
      expect(listInv.json().data.invitations.some((i: { id: string }) => i.id === inviteData.membershipId)).toBe(true);

      const accept = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/staff/invitations/${inviteData.membershipId}/accept`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
      });
      expect(accept.statusCode).toBe(200);

      // NOW Owner B can switch to Cafe A, AND Cafe B reset is now blocked as multi-cafe
      const switchOk = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/switch-cafe',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { cafeId: cafeAId },
      });
      expect(switchOk.statusCode).toBe(200);

      // Switch back to Cafe B and confirm multi-cafe block now applies
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/switch-cafe',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: { cafeId: cafeBId },
      });
      const resetBlocked = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/members/${ownerBId}/password-reset-token`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
      });
      expect(resetBlocked.statusCode).toBe(403);
      expect(resetBlocked.json().error.code).toBe('MULTI_CAFE_USER_RESET_FORBIDDEN');
    } finally {
      await app.close();
    }
  });

  it('4. modifier group/option edit/archive, option availability, attach/remove on item, table rename/deactivate, and minSelect > maxSelect rejection', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);
      const ownerB = await login(app, ownerBEmail, ownerBPass);

      // Reject minSelect > maxSelect on create
      const badGrp = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/modifier-groups',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Bad Select', minSelect: 3, maxSelect: 1 },
      });
      expect(badGrp.statusCode).toBe(400);

      const cat = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Fix Cat' },
      });
      const item = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/items',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { categoryId: cat.json().data.id, name: 'Latte', basePricePaise: 15000 },
      });
      const itemId = item.json().data.id as string;

      const grp = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/modifier-groups',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {
          name: 'Syrup',
          minSelect: 0,
          maxSelect: 2,
          options: [{ name: 'Vanilla', priceDeltaPaise: 3000 }],
        },
      });
      expect(grp.statusCode).toBe(201);
      const grpId = grp.json().data.id as string;

      // Reject partial update producing minSelect > maxSelect
      const badPatchGrp = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/modifier-groups/${grpId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { minSelect: 4 },
      });
      expect(badPatchGrp.statusCode).toBe(400);

      // Edit modifier group
      const editGrp = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/modifier-groups/${grpId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Flavored Syrup', maxSelect: 3 },
      });
      expect(editGrp.statusCode).toBe(200);
      expect(editGrp.json().data.name).toBe('Flavored Syrup');

      // Add option
      const addOpt = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/menu/modifier-groups/${grpId}/options`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Hazelnut', priceDeltaPaise: 4000 },
      });
      expect(addOpt.statusCode).toBe(201);
      const optId = addOpt.json().data.id as string;

      // Edit + toggle availability + archive option
      const toggleOpt = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/modifier-options/${optId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Roasted Hazelnut', isAvailable: false },
      });
      expect(toggleOpt.statusCode).toBe(200);
      expect(toggleOpt.json().data.isAvailable).toBe(false);
      expect(toggleOpt.json().data.name).toBe('Roasted Hazelnut');

      const archiveOpt = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/modifier-options/${optId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { isArchived: true },
      });
      expect(archiveOpt.statusCode).toBe(200);
      expect(archiveOpt.json().data.isArchived).toBe(true);

      // Attach & remove modifier group on existing item
      const attach = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/menu/items/${itemId}/modifier-groups`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { modifierGroupId: grpId, sortOrder: 1 },
      });
      expect(attach.statusCode).toBe(201);

      const detach = await app.inject({
        method: 'DELETE',
        url: `/api/v1/staff/menu/items/${itemId}/modifier-groups/${grpId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
      });
      expect(detach.statusCode).toBe(200);

      // Archive modifier group
      const archGrp = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/menu/modifier-groups/${grpId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { isArchived: true },
      });
      expect(archGrp.statusCode).toBe(200);

      // Table rename & deactivate
      const tbl = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { tableLabel: 'T-OLD' },
      });
      const tableId = tbl.json().data.id as string;

      const patchTbl = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/tables/${tableId}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { tableLabel: 'T-NEW', isActive: false },
      });
      expect(patchTbl.statusCode).toBe(200);
      expect(patchTbl.json().data.tableLabel).toBe('T-NEW');
      expect(patchTbl.json().data.isActive).toBe(false);

      // Cross-cafe isolation: Owner B gets 404 on every new endpoint
      const crossCalls = await Promise.all([
        app.inject({
          method: 'PATCH',
          url: `/api/v1/staff/menu/modifier-groups/${grpId}`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerB },
          payload: { name: 'Hack' },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/menu/modifier-groups/${grpId}/options`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerB },
          payload: { name: 'Hack Opt', priceDeltaPaise: 100 },
        }),
        app.inject({
          method: 'PATCH',
          url: `/api/v1/staff/menu/modifier-options/${optId}`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerB },
          payload: { isAvailable: false },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/staff/menu/items/${itemId}/modifier-groups`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerB },
          payload: { modifierGroupId: grpId },
        }),
        app.inject({
          method: 'DELETE',
          url: `/api/v1/staff/menu/items/${itemId}/modifier-groups/${grpId}`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerB },
        }),
        app.inject({
          method: 'PATCH',
          url: `/api/v1/staff/tables/${tableId}`,
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerB },
          payload: { tableLabel: 'Steal' },
        }),
      ]);
      for (const r of crossCalls) {
        expect(r.statusCode).toBe(404);
      }
    } finally {
      await app.close();
    }
  });

  it('5. invalid times, duplicate days, duplicate names return 4xx (never 500) and invoiceNumberPattern is NOT editable', async () => {
    const app = await makeApp();
    try {
      const ownerA = await login(app, ownerAEmail, ownerAPass);

      // Invalid times
      const badTime = await app.inject({
        method: 'PUT',
        url: '/api/v1/staff/cafe/hours',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {
          hours: [{ dayOfWeek: 1, isClosed: false, openTimeLocal: '25:99', closeTimeLocal: '26:00' }],
        },
      });
      expect(badTime.statusCode).toBe(400);

      // Duplicate days
      const dupDays = await app.inject({
        method: 'PUT',
        url: '/api/v1/staff/cafe/hours',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {
          hours: [
            { dayOfWeek: 1, isClosed: false, openTimeLocal: '09:00', closeTimeLocal: '21:00' },
            { dayOfWeek: 1, isClosed: false, openTimeLocal: '10:00', closeTimeLocal: '22:00' },
          ],
        },
      });
      expect(dupDays.statusCode).toBe(400);

      // Duplicate category name returns 409 (never 500)
      const c1 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'Unique Tea' },
      });
      expect(c1.statusCode).toBe(201);
      const c2 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/menu/categories',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { name: 'unique tea' },
      });
      expect(c2.statusCode).toBe(409);

      // Duplicate table label on rename returns 409
      await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { tableLabel: 'DUP-A' },
      });
      const tb2 = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/tables',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { tableLabel: 'DUP-B' },
      });
      const dupRename = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/tables/${tb2.json().data.id}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { tableLabel: 'DUP-A' },
      });
      expect(dupRename.statusCode).toBe(409);

      // invoiceNumberPattern MUST NOT be editable
      const editPattern = await app.inject({
        method: 'PATCH',
        url: '/api/v1/staff/cafe/settings',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { invoiceNumberPattern: 'SUPER-LONG-INVALID-PATTERN-{SEQ6}' },
      });
      expect(editPattern.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
