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

describe('Part A — M3 Review Findings (Regression Suite)', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let cafeBSlug: string;

  const ownerAEmail = `m3f-owner-a-${suffix}@test.local`;
  const ownerAPass = `OwnerA!${suffix}-pw`;
  const rehiredEmail = `m3f-rehired-${suffix}@test.local`;
  const rehiredPass = `Rehired!${suffix}-pw`;
  const declinerEmail = `m3f-decliner-${suffix}@test.local`;
  const declinerPass = `Decliner!${suffix}-pw`;

  let rehiredUserId: string;
  let declinerUserId: string;
  let cafeAOwnerId: string;

  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (!testDbUrl || !testAdminDbUrl) {
      throw new Error('TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL must be set.');
    }
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m3f-a-${suffix}`;
    cafeBSlug = `m3f-b-${suffix}`;

    const cafeA = await adminPrisma.cafe.create({
      data: { slug: cafeASlug, name: 'M3F Cafe A', invoiceCafeCode: 'R1' },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: { slug: cafeBSlug, name: 'M3F Cafe B', invoiceCafeCode: 'R2' },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    const [pOA, pReh, pDec] = await Promise.all([
      hashPassword(ownerAPass),
      hashPassword(rehiredPass),
      hashPassword(declinerPass),
    ]);

    const uOA = await adminPrisma.user.create({
      data: { email: ownerAEmail, fullName: 'Owner A', passwordHash: pOA },
    });
    const uReh = await adminPrisma.user.create({
      data: { email: rehiredEmail, fullName: 'Rehired Staff', passwordHash: pReh },
    });
    const uDec = await adminPrisma.user.create({
      data: { email: declinerEmail, fullName: 'Decliner Staff', passwordHash: pDec },
    });

    cafeAOwnerId = uOA.id;
    rehiredUserId = uReh.id;
    declinerUserId = uDec.id;
    createdUserIds.push(cafeAOwnerId, rehiredUserId, declinerUserId);

    await adminPrisma.cafeMembership.create({
      data: { cafeId: cafeAId, userId: cafeAOwnerId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
    });
    // Rehired/former staff: previously accepted and now REVOKED (zero active memberships anywhere).
    await adminPrisma.cafeMembership.create({
      data: {
        cafeId: cafeBId,
        userId: rehiredUserId,
        role: 'BARISTA_STAFF',
        status: 'REVOKED',
        isActive: false,
        acceptedAt: new Date(Date.now() - 86_400_000),
        revokedAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    if (adminPrisma) {
      await adminPrisma.whatsappOtpChallenge.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.customerSession.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.consentLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.customer.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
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

  async function makeApp(opts?: {
    enableGlobalRateLimit?: boolean;
    otpDailyMaxPerPhoneGlobal?: number;
    otpDailyMaxPerCafe?: number;
  }) {
    const whatsapp = new MockWhatsAppAdapter({ nodeEnv: 'test' });
    return buildApp({
      logger: createLogger('silent'),
      prisma,
      whatsappAdapter: whatsapp,
      customerAuthConfig: {
        otpTtlMin: 5,
        customerSessionTtlHours: 168,
        consentNoticeVersion: '2026-12-v1',
        ...(opts?.otpDailyMaxPerPhoneGlobal !== undefined
          ? { otpDailyMaxPerPhoneGlobal: opts.otpDailyMaxPerPhoneGlobal }
          : {}),
        ...(opts?.otpDailyMaxPerCafe !== undefined
          ? { otpDailyMaxPerCafe: opts.otpDailyMaxPerCafe }
          : {}),
      },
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
    return res;
  }

  it('1. former staff with ZERO active memberships can sign in with invitations-only access and accept a pending invite', async () => {
    const app = await makeApp();
    try {
      const ownerRes = await login(app, ownerAEmail, ownerAPass);
      expect(ownerRes.statusCode).toBe(200);
      const ownerCookie = extractCookie(ownerRes.headers['set-cookie'], 'zip_staff');

      // Cafe A invites the former Cafe B barista
      const invRes = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/members',
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { email: rehiredEmail, fullName: 'Rehired Staff', role: 'BARISTA_STAFF' },
      });
      expect(invRes.statusCode).toBe(201);
      const inviteId = invRes.json().data.membershipId as string;

      // Former staff MUST be able to sign in (invitations-only session!)
      const rehiredLogin = await login(app, rehiredEmail, rehiredPass);
      expect(rehiredLogin.statusCode).toBe(200);
      const rehiredCookie = extractCookie(rehiredLogin.headers['set-cookie'], 'zip_staff');

      // Must NOT have access to cafe/staff/menu endpoints while invite is pending
      for (const path of ['/api/v1/staff/cafe', '/api/v1/staff/menu/items', '/api/v1/staff/tables']) {
        const denied = await app.inject({
          method: 'GET',
          url: path,
          cookies: { zip_staff: rehiredCookie },
        });
        expect(denied.statusCode).toBe(403);
      }

      // CAN view & accept pending invitations
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/invitations',
        cookies: { zip_staff: rehiredCookie },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().data.invitations.some((i: { id: string }) => i.id === inviteId)).toBe(true);

      const acceptRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/staff/invitations/${inviteId}/accept`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: rehiredCookie },
      });
      expect(acceptRes.statusCode).toBe(200);

      // NOW has normal staff access to Cafe A!
      const cafeOk = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/cafe',
        cookies: { zip_staff: rehiredCookie },
      });
      expect(cafeOk.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('2. owner CANNOT reactivate a DECLINED invitation (only previously accepted memberships)', async () => {
    const app = await makeApp();
    try {
      const ownerRes = await login(app, ownerAEmail, ownerAPass);
      const ownerCookie = extractCookie(ownerRes.headers['set-cookie'], 'zip_staff');

      // Create declined invitation directly (never accepted)
      const declined = await adminPrisma.cafeMembership.create({
        data: {
          cafeId: cafeAId,
          userId: declinerUserId,
          role: 'BARISTA_STAFF',
          status: 'DECLINED',
          isActive: false,
          acceptedAt: null,
          revokedAt: new Date(),
        },
      });

      const reactivateDenied = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/members/${declined.id}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { isActive: true },
      });
      expect(reactivateDenied.statusCode).toBe(409);

      // Also verify a previously ACCEPTED + REVOKED membership CAN still be reactivated
      const prevAccepted = await adminPrisma.cafeMembership.create({
        data: {
          cafeId: cafeAId,
          userId: (
            await adminPrisma.user.create({
              data: {
                email: `m3f-prevacc-${suffix}@test.local`,
                fullName: 'Prev Accepted',
                passwordHash: await hashPassword(`PrevAcc!${suffix}-pw`),
              },
            })
          ).id,
          role: 'BARISTA_STAFF',
          status: 'REVOKED',
          isActive: false,
          acceptedAt: new Date(Date.now() - 86_400_000),
          revokedAt: new Date(),
        },
      });
      createdUserIds.push(prevAccepted.userId);

      const reactivateOk = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/members/${prevAccepted.id}`,
        headers: { origin: ORIGIN },
        cookies: { zip_staff: ownerCookie },
        payload: { isActive: true },
      });
      expect(reactivateOk.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('3. busy cafe Wi-Fi: per-IP limits allow high shared traffic for public menu and OTP request', async () => {
    const app = await makeApp({ enableGlobalRateLimit: true });
    try {
      // 150 public menu requests from the same cafe Wi-Fi IP must ALL succeed (limit raised well above 120!)
      for (let i = 0; i < 150; i++) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/public/${cafeASlug}/menu`,
          remoteAddress: '10.88.0.10',
        });
        expect(res.statusCode).toBe(200);
      }

      // 15 distinct customers on the same cafe Wi-Fi IP requesting OTP must ALL succeed (old IP limit was 10!)
      for (let i = 0; i < 15; i++) {
        const phone = `+91980000${String(1000 + i)}`;
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
          remoteAddress: '10.88.0.20',
          headers: { origin: ORIGIN },
          payload: { phone },
        });
        expect(res.statusCode).toBe(200);
      }

      // Per-phone limit remains STRICT (4th OTP for same phone on different IPs is still blocked!)
      const strictPhone = '+919811112222';
      for (let i = 0; i < 3; i++) {
        expect(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
              remoteAddress: `10.88.1.${i}`,
              headers: { origin: ORIGIN },
              payload: { phone: strictPhone },
            })
          ).statusCode,
        ).toBe(200);
      }
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
            remoteAddress: '10.88.1.99',
            headers: { origin: ORIGIN },
            payload: { phone: strictPhone },
          })
        ).statusCode,
      ).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('4. DB-backed daily OTP caps per phone (across ALL cafes) and per cafe persist across app restarts', async () => {
    const phone = '+919822223333';

    // Cap: 2 OTPs/day per phone globally across ALL cafes
    const app1 = await makeApp({ otpDailyMaxPerPhoneGlobal: 2, otpDailyMaxPerCafe: 100 });
    try {
      expect(
        (
          await app1.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
            remoteAddress: '10.77.0.1',
            headers: { origin: ORIGIN },
            payload: { phone },
          })
        ).statusCode,
      ).toBe(200);

      expect(
        (
          await app1.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeBSlug}/auth/otp/request`,
            remoteAddress: '10.77.0.2',
            headers: { origin: ORIGIN },
            payload: { phone },
          })
        ).statusCode,
      ).toBe(200);
    } finally {
      await app1.close();
    }

    // Simulate full server restart with a brand-new Fastify instance!
    const app2 = await makeApp({ otpDailyMaxPerPhoneGlobal: 2, otpDailyMaxPerCafe: 100 });
    try {
      const blockedGlobal = await app2.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
        remoteAddress: '10.77.0.3',
        headers: { origin: ORIGIN },
        payload: { phone },
      });
      expect(blockedGlobal.statusCode).toBe(429);
      expect(blockedGlobal.json().error.code).toBe('OTP_DAILY_LIMIT_EXCEEDED');
    } finally {
      await app2.close();
    }

    // Per-cafe daily cap persists across restart (Cafe B cap = 2; already has 1 from above!)
    const app3 = await makeApp({ otpDailyMaxPerPhoneGlobal: 50, otpDailyMaxPerCafe: 2 });
    try {
      expect(
        (
          await app3.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeBSlug}/auth/otp/request`,
            remoteAddress: '10.77.1.1',
            headers: { origin: ORIGIN },
            payload: { phone: '+919833334444' },
          })
        ).statusCode,
      ).toBe(200);

      const blockedCafe = await app3.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeBSlug}/auth/otp/request`,
        remoteAddress: '10.77.1.2',
        headers: { origin: ORIGIN },
        payload: { phone: '+919844445555' },
      });
      expect(blockedCafe.statusCode).toBe(429);
      expect(blockedCafe.json().error.code).toBe('OTP_DAILY_LIMIT_EXCEEDED');
    } finally {
      await app3.close();
    }
  });
});
