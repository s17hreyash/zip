import { pbkdf2Sync, randomUUID } from 'node:crypto';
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

describe('M8.1 — Offline 6-Digit Staff PIN Setup, Lock Reset & Device sync-auth', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeBId: string;
  let deviceAId: string;
  let revokedDeviceAId: string;
  let virtualDeviceAId: string;
  let ownerAUserId: string;
  let mgrAUserId: string;
  let staffAUserId: string;
  let ownerBUserId: string;

  const ownerAEmail = `m81-oa-${suffix}@test.local`;
  const mgrAEmail = `m81-ma-${suffix}@test.local`;
  const staffAEmail = `m81-sa-${suffix}@test.local`;
  const ownerBEmail = `m81-ob-${suffix}@test.local`;
  const pass = `M81Pass!${suffix}`;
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

    const cafeA = await adminPrisma.cafe.create({
      data: {
        slug: `m81-a-${suffix}`,
        name: 'M81 Cafe A',
        invoiceCafeCode: 'P1',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: {
        slug: `m81-b-${suffix}`,
        name: 'M81 Cafe B',
        invoiceCafeCode: 'P2',
        timezone: 'Asia/Kolkata',
        onlineStatus: 'ONLINE',
      },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    await adminPrisma.cafeSettings.createMany({
      data: [
        { cafeId: cafeAId, offlinePinWindowHours: 72, offlineIdleLockMin: 15 },
        { cafeId: cafeBId, offlinePinWindowHours: 24, offlineIdleLockMin: 10 },
      ],
    });

    const pwHash = await hashPassword(pass);
    const [uOA, uMA, uSA, uOB] = await Promise.all([
      adminPrisma.user.create({ data: { email: ownerAEmail, fullName: 'Owner A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: mgrAEmail, fullName: 'Manager A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: staffAEmail, fullName: 'Barista A', passwordHash: pwHash } }),
      adminPrisma.user.create({ data: { email: ownerBEmail, fullName: 'Owner B', passwordHash: pwHash } }),
    ]);
    ownerAUserId = uOA.id;
    mgrAUserId = uMA.id;
    staffAUserId = uSA.id;
    ownerBUserId = uOB.id;
    createdUserIds.push(uOA.id, uMA.id, uSA.id, uOB.id);

    await adminPrisma.cafeMembership.createMany({
      data: [
        { cafeId: cafeAId, userId: uOA.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeAId, userId: uMA.id, role: 'MANAGER', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeAId, userId: uSA.id, role: 'BARISTA_STAFF', status: 'ACTIVE', acceptedAt: new Date() },
        { cafeId: cafeBId, userId: uOB.id, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
      ],
    });

    const [dev, revDev, virtDev] = await Promise.all([
      adminPrisma.device.create({
        data: {
          cafeId: cafeAId,
          deviceCode: 'D1',
          label: 'Counter 1',
          deviceType: 'POS_COUNTER',
          osPlatform: 'windows',
          status: 'ACTIVE',
        },
      }),
      adminPrisma.device.create({
        data: {
          cafeId: cafeAId,
          deviceCode: 'D2',
          label: 'Lost Tablet',
          deviceType: 'POS_COUNTER',
          osPlatform: 'android',
          status: 'REVOKED',
          revokedAt: new Date(),
        },
      }),
      adminPrisma.device.create({
        data: {
          cafeId: cafeAId,
          deviceCode: 'WB',
          label: 'Online Web',
          deviceType: 'SHARED_POS_KITCHEN',
          osPlatform: 'web',
          status: 'ACTIVE',
          isVirtualOnline: true,
        },
      }),
    ]);
    deviceAId = dev.id;
    revokedDeviceAId = revDev.id;
    virtualDeviceAId = virtDev.id;
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await adminPrisma.staffSession.deleteMany({ where: { userId: { in: createdUserIds } } });
    }
    for (const id of createdCafeIds) {
      await adminPrisma.auditLog.deleteMany({ where: { cafeId: id } });
      await adminPrisma.device.deleteMany({ where: { cafeId: id } });
      await adminPrisma.cafeSettings.deleteMany({ where: { cafeId: id } });
      await adminPrisma.cafeMembership.deleteMany({ where: { cafeId: id } });
      await adminPrisma.cafe.deleteMany({ where: { id } });
    }
    if (createdUserIds.length > 0) {
      await adminPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
    await adminPrisma.$disconnect();
  });

  it('validates 6-digit PIN, hashes securely, never grants online login, handles sync-auth revocation, lock reset, and cross-cafe isolation', async () => {
    const app = await makeApp();
    try {
      const ownerA = await loginStaff(app, ownerAEmail);
      const mgrA = await loginStaff(app, mgrAEmail);
      const staffA = await loginStaff(app, staffAEmail);
      const ownerB = await loginStaff(app, ownerBEmail);

      // 1. Rejects non-6-digit PINs
      for (const badPin of ['1234', '12345', '1234567', '12ab56', ' 12345']) {
        const bad = await app.inject({
          method: 'POST',
          url: '/api/v1/staff/me/offline-pin',
          headers: { origin: ORIGIN },
          cookies: { zip_staff: ownerA },
          payload: { pin: badPin },
        });
        expect(bad.statusCode).toBe(400);
      }

      // 2. Owner A, Manager A, Barista A, and Owner B (other cafe) set 6-digit PINs
      const pinOwnerA = '482913';
      const pinStaffA = '739154';
      const setOA = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/me/offline-pin',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: { pin: pinOwnerA },
      });
      expect(setOA.statusCode).toBe(200);
      expect(setOA.json().data.offlinePinEnabled).toBe(true);
      expect(setOA.json().data.pinLength).toBe(6);
      expect(JSON.stringify(setOA.json())).not.toContain(pinOwnerA);
      const oaPinVersion = setOA.json().data.pinVersion as number;

      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/staff/me/offline-pin',
            headers: { origin: ORIGIN },
            cookies: { zip_staff: staffA },
            payload: { pin: pinStaffA },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/staff/me/offline-pin',
            headers: { origin: ORIGIN },
            cookies: { zip_staff: ownerB },
            payload: { pin: '112233' },
          })
        ).statusCode,
      ).toBe(200);

      // Verify raw PIN is NOT stored in DB (Argon2id hash stored instead)
      const memRow = await adminPrisma.cafeMembership.findUniqueOrThrow({
        where: { cafeId_userId: { cafeId: cafeAId, userId: ownerAUserId } },
      });
      expect(memRow.offlinePinHash).toBeTruthy();
      expect(memRow.offlinePinHash).not.toContain(pinOwnerA);
      expect(memRow.offlinePinHash!.startsWith('$argon2id$')).toBe(true);

      // 3. Offline PIN must NEVER grant online access
      const pinLoginAttempt = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ORIGIN },
        payload: { identifier: ownerAEmail, password: pinOwnerA },
      });
      expect(pinLoginAttempt.statusCode).toBe(401);

      // 4. sync-auth returns ONLY Cafe A's active enabled non-locked staff with PBKDF2-SHA256 verifiers
      const sync1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/devices/${deviceAId}/sync-auth`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {},
      });
      expect(sync1.statusCode).toBe(200);
      const sData = sync1.json().data;
      expect(sData.cafeId).toBe(cafeAId);
      expect(sData.deviceId).toBe(deviceAId);
      expect(sData.deviceCode).toBe('D1');
      expect(sData.offlinePinWindowHours).toBe(72);
      expect(sData.offlineIdleLockMin).toBe(15);
      expect(sData.pinLength).toBe(6);
      expect(sData.pinAlgorithm).toBe('PBKDF2-SHA256');
      expect(sData.pinIterations).toBe(210000);

      const staffList = sData.staff as Array<{
        userId: string;
        role: string;
        pinVersion: number;
        pinSalt: string;
        pinVerifier: string;
      }>;
      const syncedIds = staffList.map((s) => s.userId);
      expect(syncedIds).toContain(ownerAUserId);
      expect(syncedIds).toContain(staffAUserId);
      // Manager A has no PIN set; Owner B belongs to Cafe B!
      expect(syncedIds).not.toContain(mgrAUserId);
      expect(syncedIds).not.toContain(ownerBUserId);

      // Verify PBKDF2-SHA256 verifier matches pinOwnerA and raw PIN / Argon2 hash are NEVER returned
      const oaEntry = staffList.find((s) => s.userId === ownerAUserId)!;
      const recomputed = pbkdf2Sync(
        pinOwnerA,
        Buffer.from(oaEntry.pinSalt, 'hex'),
        210000,
        32,
        'sha256',
      ).toString('hex');
      expect(oaEntry.pinVerifier).toBe(recomputed);
      expect(JSON.stringify(sData)).not.toContain(pinOwnerA);
      expect(JSON.stringify(sData)).not.toContain('$argon2id$');
      expect(JSON.stringify(sData)).not.toContain('passwordHash');

      // 5. Revoked device rejected with DEVICE_REVOKED & wipeOfflineAuth=true; virtual device rejected; cross-cafe 404
      const revRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/devices/${revokedDeviceAId}/sync-auth`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {},
      });
      expect(revRes.statusCode).toBe(403);
      expect(revRes.json().error.code).toBe('DEVICE_REVOKED');
      expect(revRes.json().error.details?.wipeOfflineAuth).toBe(true);

      const virtRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/devices/${virtualDeviceAId}/sync-auth`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {},
      });
      expect(virtRes.statusCode).toBe(400);

      const crossDev = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/devices/${deviceAId}/sync-auth`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
        payload: {},
      });
      expect(crossDev.statusCode).toBe(404);

      // 6. Lock Barista A offline -> removed from sync-auth; BARISTA_STAFF cannot reset lock; Manager can reset lock
      await adminPrisma.cafeMembership.update({
        where: { cafeId_userId: { cafeId: cafeAId, userId: staffAUserId } },
        data: { pinLockedOfflineUntilReset: true },
      });

      const sync2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/devices/${deviceAId}/sync-auth`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {
          cachedUsers: [
            { userId: ownerAUserId, pinVersion: oaPinVersion },
            { userId: staffAUserId, pinVersion: 2 },
          ],
        },
      });
      expect(sync2.statusCode).toBe(200);
      expect(sync2.json().data.removedUserIds).toContain(staffAUserId);
      expect((sync2.json().data.staff as Array<{ userId: string }>).map((s) => s.userId)).not.toContain(staffAUserId);

      // Barista cannot reset own lock (403)
      const selfReset = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/memberships/${staffAUserId}/reset-pin-lock`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: staffA },
      });
      expect(selfReset.statusCode).toBe(403);

      // Cafe B owner cannot reset Cafe A staff lock (404)
      const crossReset = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/memberships/${staffAUserId}/reset-pin-lock`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerB },
      });
      expect(crossReset.statusCode).toBe(404);

      // Manager A resets Barista A's lock -> restored in sync-auth with bumped pinVersion
      const resetRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/memberships/${staffAUserId}/reset-pin-lock`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: mgrA },
      });
      expect(resetRes.statusCode).toBe(200);
      expect(resetRes.json().data.pinLockedOfflineUntilReset).toBe(false);

      const sync3 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/devices/${deviceAId}/sync-auth`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerA },
        payload: {},
      });
      expect((sync3.json().data.staff as Array<{ userId: string }>).map((s) => s.userId)).toContain(staffAUserId);

      // Audit logs contain NO raw PINs, salts, or verifiers
      const logs = await adminPrisma.auditLog.findMany({ where: { cafeId: cafeAId } });
      const logsJson = JSON.stringify(logs, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      expect(logsJson).not.toContain(pinOwnerA);
      expect(logsJson).not.toContain(pinStaffA);
      expect(logsJson).not.toContain(oaEntry.pinSalt);
      expect(logsJson).not.toContain(oaEntry.pinVerifier);
      expect(logsJson).not.toContain('$argon2id$');
    } finally {
      await app.close();
    }
  });
});
