import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { updateCafeMember } from '../src/modules/auth/auth.service.js';
import { hashPassword, hashToken } from '../src/shared/crypto.js';
import { createPrismaClient } from '../src/shared/db.js';
import { loadDotEnvIfPresent } from '../src/shared/env.js';
import { createLogger } from '../src/shared/logger.js';

const execFileAsync = promisify(execFile);

loadDotEnvIfPresent('.env');

const testDbUrl = process.env.TEST_DATABASE_URL ?? '';
const testAdminDbUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? '';
const ALLOWED_ORIGIN = 'http://127.0.0.1:3000';

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const hit = list.find((c) => c.startsWith(`${name}=`));
  if (!hit) return '';
  return hit.slice(name.length + 1).split(';')[0] ?? '';
}

describe('M1 — Staff Auth, Multi-Cafe RBAC, Reset Tokens, CSRF, Rate Limit & Immutable Audit Logs', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeBId: string;

  let ownerAUserId: string;
  let ownerAMembershipId: string;
  const ownerAEmail = `owner-a-${suffix}@test.local`;
  const ownerAPassword = `OwnerA!${suffix}-pass`;

  let managerAUserId: string;
  let managerAMembershipId: string;
  const managerAEmail = `manager-a-${suffix}@test.local`;
  const managerAPassword = `ManagerA!${suffix}-pass`;

  let baristaAUserId: string;
  let baristaAMembershipId: string;
  const baristaAEmail = `barista-a-${suffix}@test.local`;
  const baristaAPassword = `BaristaA!${suffix}-pass`;

  let ownerBUserId: string;
  let ownerBMembershipId: string;
  const ownerBEmail = `owner-b-${suffix}@test.local`;
  const ownerBPassword = `OwnerB!${suffix}-pass`;

  let sharedUserId: string;
  const sharedEmail = `shared-${suffix}@test.local`;
  const sharedPassword = `Shared!${suffix}-pass`;

  const createdCafeIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (!testDbUrl || !testAdminDbUrl) {
      throw new Error('TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL must be set.');
    }
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    const cafeA = await prisma.cafe.create({
      data: { slug: `m1-a-${suffix}`, name: 'M1 Cafe A', invoiceCafeCode: 'M1' },
    });
    const cafeB = await prisma.cafe.create({
      data: { slug: `m1-b-${suffix}`, name: 'M1 Cafe B', invoiceCafeCode: 'M2' },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);

    const [pOA, pMA, pBA, pOB, pSh] = await Promise.all([
      hashPassword(ownerAPassword),
      hashPassword(managerAPassword),
      hashPassword(baristaAPassword),
      hashPassword(ownerBPassword),
      hashPassword(sharedPassword),
    ]);

    const ownerA = await prisma.user.create({
      data: { email: ownerAEmail, fullName: 'Owner A', passwordHash: pOA },
    });
    const managerA = await prisma.user.create({
      data: { email: managerAEmail, fullName: 'Manager A', passwordHash: pMA },
    });
    const baristaA = await prisma.user.create({
      data: { email: baristaAEmail, fullName: 'Barista A', passwordHash: pBA },
    });
    const ownerB = await prisma.user.create({
      data: { email: ownerBEmail, fullName: 'Owner B', passwordHash: pOB },
    });
    const shared = await prisma.user.create({
      data: { email: sharedEmail, fullName: 'Shared User', passwordHash: pSh },
    });

    ownerAUserId = ownerA.id;
    managerAUserId = managerA.id;
    baristaAUserId = baristaA.id;
    ownerBUserId = ownerB.id;
    sharedUserId = shared.id;
    createdUserIds.push(ownerAUserId, managerAUserId, baristaAUserId, ownerBUserId, sharedUserId);

    const mOA = await prisma.cafeMembership.create({
      data: { cafeId: cafeAId, userId: ownerAUserId, role: 'OWNER' },
    });
    const mMA = await prisma.cafeMembership.create({
      data: { cafeId: cafeAId, userId: managerAUserId, role: 'MANAGER' },
    });
    const mBA = await prisma.cafeMembership.create({
      data: { cafeId: cafeAId, userId: baristaAUserId, role: 'BARISTA_STAFF' },
    });
    const mOB = await prisma.cafeMembership.create({
      data: { cafeId: cafeBId, userId: ownerBUserId, role: 'OWNER' },
    });
    await prisma.cafeMembership.create({
      data: { cafeId: cafeAId, userId: sharedUserId, role: 'MANAGER' },
    });
    await prisma.cafeMembership.create({
      data: { cafeId: cafeBId, userId: sharedUserId, role: 'BARISTA_STAFF' },
    });

    ownerAMembershipId = mOA.id;
    managerAMembershipId = mMA.id;
    baristaAMembershipId = mBA.id;
    ownerBMembershipId = mOB.id;
  });

  afterAll(async () => {
    if (adminPrisma) {
      await adminPrisma.passwordResetToken.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await adminPrisma.staffSession.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await adminPrisma.auditLog.deleteMany({
        where: { cafeId: { in: createdCafeIds } },
      });
      await adminPrisma.cafeMembership.deleteMany({
        where: { cafeId: { in: createdCafeIds } },
      });
      await adminPrisma.device.deleteMany({
        where: { cafeId: { in: createdCafeIds } },
      });
      await adminPrisma.cafeSettings.deleteMany({
        where: { cafeId: { in: createdCafeIds } },
      });
      await adminPrisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
      await adminPrisma.cafe.deleteMany({
        where: { id: { in: createdCafeIds } },
      });
      await adminPrisma.$disconnect();
    }
    if (prisma) {
      await prisma.$disconnect();
    }
  });

  async function makeTestApp(sink?: Writable, enableGlobalRateLimit = false) {
    return buildApp({
      logger: createLogger(sink ? 'info' : 'silent', sink),
      prisma,
      allowedOrigins: [ALLOWED_ORIGIN],
      cookieSecure: false,
      authConfig: { sessionTtlHours: 24, resetTokenTtlMin: 30 },
      enableGlobalRateLimit,
      checkDatabaseReady: async () => true,
    });
  }

  async function loginAs(
    app: Awaited<ReturnType<typeof makeTestApp>>,
    identifier: string,
    password: string,
  ): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/login',
      headers: { origin: ALLOWED_ORIGIN },
      payload: { identifier, password },
    });
    expect(res.statusCode).toBe(200);
    const cookieVal = extractCookieValue(res.headers['set-cookie'], 'zip_staff');
    expect(cookieVal.length).toBeGreaterThan(20);
    return cookieVal;
  }

  it('login stores only hashed session token, sets HttpOnly/SameSite=Lax cookie, /me works, logout revokes', async () => {
    const app = await makeTestApp();
    try {
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { identifier: ownerAEmail, password: ownerAPassword },
      });
      expect(loginRes.statusCode).toBe(200);
      const setCookie = String(loginRes.headers['set-cookie']);
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/SameSite=Lax/i);

      const rawToken = extractCookieValue(loginRes.headers['set-cookie'], 'zip_staff');
      // Raw token must never be stored in DB; only SHA-256 hash.
      const rawLookup = await prisma.staffSession.findUnique({ where: { tokenHash: rawToken } });
      expect(rawLookup).toBeNull();
      const hashLookup = await prisma.staffSession.findUnique({
        where: { tokenHash: hashToken(rawToken) },
      });
      expect(hashLookup).not.toBeNull();

      const meRes = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/me',
        cookies: { zip_staff: rawToken },
      });
      expect(meRes.statusCode).toBe(200);
      expect(meRes.json().data.activeCafe.id).toBe(cafeAId);

      const logoutRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/logout',
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: rawToken },
      });
      expect(logoutRes.statusCode).toBe(200);

      // Immediately rejected after logout
      const meAfter = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/me',
        cookies: { zip_staff: rawToken },
      });
      expect(meAfter.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('login does not reveal whether an account exists', async () => {
    const app = await makeTestApp();
    try {
      const unknownRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { identifier: `nobody-${suffix}@test.local`, password: 'WrongPassword123!' },
      });
      const wrongPassRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { identifier: ownerAEmail, password: 'WrongPassword123!' },
      });

      expect(unknownRes.statusCode).toBe(401);
      expect(wrongPassRes.statusCode).toBe(401);
      expect(unknownRes.json().error.code).toBe(wrongPassRes.json().error.code);
      expect(unknownRes.json().error.message).toBe(wrongPassRes.json().error.message);
    } finally {
      await app.close();
    }
  });

  it('staff of Cafe A cannot read or change anything in Cafe B', async () => {
    const app = await makeTestApp();
    try {
      const ownerAToken = await loginAs(app, ownerAEmail, ownerAPassword);
      const ownerBToken = await loginAs(app, ownerBEmail, ownerBPassword);

      // Cannot switch to Cafe B
      const switchRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/switch-cafe',
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerAToken },
        payload: { cafeId: cafeBId },
      });
      expect(switchRes.statusCode).toBe(403);
      expect(switchRes.json().error.code).toBe('CAFE_ACCESS_DENIED');

      // Cafe A member list contains zero Cafe B-only members
      const membersRes = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/members',
        cookies: { zip_staff: ownerAToken },
      });
      expect(membersRes.statusCode).toBe(200);
      const memberIds = (membersRes.json().data.members as Array<{ userId: string }>).map(
        (m) => m.userId,
      );
      expect(memberIds).not.toContain(ownerBUserId);

      // Cannot modify Cafe B membership
      const patchB = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/members/${ownerBMembershipId}`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerAToken },
        payload: { isActive: false },
      });
      expect(patchB.statusCode).toBe(404);

      // Cannot issue password reset for Cafe B-only owner
      const resetB = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/members/${ownerBUserId}/password-reset-token`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerAToken },
      });
      expect(resetB.statusCode).toBe(404);

      // Cafe A audit logs never contain Cafe B entries
      const logsA = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/audit-logs',
        cookies: { zip_staff: ownerAToken },
      });
      const logsB = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/audit-logs',
        cookies: { zip_staff: ownerBToken },
      });
      expect(logsA.statusCode).toBe(200);
      expect(logsB.statusCode).toBe(200);
      for (const entry of logsA.json().data.logs as Array<{ cafeId: string }>) {
        expect(entry.cafeId).toBe(cafeAId);
      }
      for (const entry of logsB.json().data.logs as Array<{ cafeId: string }>) {
        expect(entry.cafeId).toBe(cafeBId);
      }
    } finally {
      await app.close();
    }
  });

  it('enforces RBAC permissions for BARISTA_STAFF, MANAGER, and OWNER', async () => {
    const app = await makeTestApp();
    try {
      const baristaToken = await loginAs(app, baristaAEmail, baristaAPassword);
      const managerToken = await loginAs(app, managerAEmail, managerAPassword);

      // Barista blocked from member list, member manage, password reset, and audit logs
      for (const req of [
        { method: 'GET' as const, url: '/api/v1/staff/members' },
        { method: 'PATCH' as const, url: `/api/v1/staff/members/${managerAMembershipId}`, payload: { role: 'OWNER' } },
        { method: 'POST' as const, url: `/api/v1/staff/members/${managerAUserId}/password-reset-token` },
        { method: 'GET' as const, url: '/api/v1/staff/audit-logs' },
      ]) {
        const res = await app.inject({
          method: req.method,
          url: req.url,
          headers: { origin: ALLOWED_ORIGIN },
          cookies: { zip_staff: baristaToken },
          ...(req.payload ? { payload: req.payload } : {}),
        });
        expect(res.statusCode).toBe(403);
      }

      // Manager can read members, but cannot manage roles, issue resets, or view audit logs
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/staff/members',
            cookies: { zip_staff: managerToken },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/staff/members/${ownerAMembershipId}`,
            headers: { origin: ALLOWED_ORIGIN },
            cookies: { zip_staff: managerToken },
            payload: { role: 'BARISTA_STAFF' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/staff/members/${baristaAUserId}/password-reset-token`,
            headers: { origin: ALLOWED_ORIGIN },
            cookies: { zip_staff: managerToken },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/staff/audit-logs',
            cookies: { zip_staff: managerToken },
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('changing a role or deactivating a staff member immediately revokes their active sessions', async () => {
    const app = await makeTestApp();
    try {
      const ownerToken = await loginAs(app, ownerAEmail, ownerAPassword);
      const baristaToken = await loginAs(app, baristaAEmail, baristaAPassword);

      // Role change BARISTA_STAFF -> MANAGER revokes active session immediately
      const promoteRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/members/${baristaAMembershipId}`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerToken },
        payload: { role: 'MANAGER' },
      });
      expect(promoteRes.statusCode).toBe(200);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/auth/staff/me',
            cookies: { zip_staff: baristaToken },
          })
        ).statusCode,
      ).toBe(401);

      // Re-login & deactivate -> session revoked immediately and cannot log back in
      const baristaToken2 = await loginAs(app, baristaAEmail, baristaAPassword);
      const deactivateRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/members/${baristaAMembershipId}`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerToken },
        payload: { isActive: false },
      });
      expect(deactivateRes.statusCode).toBe(200);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/auth/staff/me',
            cookies: { zip_staff: baristaToken2 },
          })
        ).statusCode,
      ).toBe(401);

      const relogin = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { identifier: baristaAEmail, password: baristaAPassword },
      });
      expect(relogin.statusCode).toBe(401);

      // Reactivate for downstream tests
      await prisma.cafeMembership.update({
        where: { id: baristaAMembershipId },
        data: { role: 'BARISTA_STAFF', status: 'ACTIVE', isActive: true, revokedAt: null },
      });
    } finally {
      await app.close();
    }
  });

  it('owner of Cafe A CANNOT reset password of a user who also belongs to Cafe B', async () => {
    const app = await makeTestApp();
    try {
      const ownerAToken = await loginAs(app, ownerAEmail, ownerAPassword);
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/members/${sharedUserId}/password-reset-token`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerAToken },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('MULTI_CAFE_USER_RESET_FORBIDDEN');

      // Audit log recorded the blocked attempt
      const auditRow = await prisma.auditLog.findFirst({
        where: {
          cafeId: cafeAId,
          action: 'staff.password_reset_blocked_multi_cafe',
          entityId: sharedUserId,
        },
      });
      expect(auditRow).not.toBeNull();
    } finally {
      await app.close();
    }
  });

  it('reset token works once, expires, and revokes all active sessions on use', async () => {
    const app = await makeTestApp();
    try {
      const ownerAToken = await loginAs(app, ownerAEmail, ownerAPassword);
      const baristaToken = await loginAs(app, baristaAEmail, baristaAPassword);

      const issueRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/members/${baristaAUserId}/password-reset-token`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerAToken },
      });
      expect(issueRes.statusCode).toBe(201);
      const resetToken = issueRes.json().data.resetToken as string;
      expect(resetToken.length).toBeGreaterThan(20);

      // Consume token once -> succeeds & revokes existing session
      const newPassword = `BaristaNew!${suffix}-99`;
      const confirm1 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/password-reset/confirm',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { token: resetToken, newPassword },
      });
      expect(confirm1.statusCode).toBe(200);

      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/auth/staff/me',
            cookies: { zip_staff: baristaToken },
          })
        ).statusCode,
      ).toBe(401);

      // Re-using same token fails
      const confirm2 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/password-reset/confirm',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { token: resetToken, newPassword: `Another!${suffix}-123` },
      });
      expect(confirm2.statusCode).toBe(400);
      expect(confirm2.json().error.code).toBe('INVALID_RESET_TOKEN');

      // Expired token fails
      const expiredRaw = randomUUID() + randomUUID();
      await prisma.passwordResetToken.create({
        data: {
          userId: baristaAUserId,
          cafeId: cafeAId,
          issuedByUserId: ownerAUserId,
          tokenHash: hashToken(expiredRaw),
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
      const expiredRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/password-reset/confirm',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { token: expiredRaw, newPassword: `ExpiredTry!${suffix}-123` },
      });
      expect(expiredRes.statusCode).toBe(400);
      expect(expiredRes.json().error.code).toBe('INVALID_RESET_TOKEN');

      // Login works with new password
      await loginAs(app, baristaAEmail, newPassword);
    } finally {
      await app.close();
    }
  });

  it('rejects state-changing requests from disallowed origins (CSRF protection)', async () => {
    const app = await makeTestApp();
    try {
      const evilRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: 'https://evil.example' },
        payload: { identifier: ownerAEmail, password: ownerAPassword },
      });
      expect(evilRes.statusCode).toBe(403);
      expect(evilRes.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');

      const nullRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: 'null' },
        payload: { identifier: ownerAEmail, password: ownerAPassword },
      });
      expect(nullRes.statusCode).toBe(403);
      expect(nullRes.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');
    } finally {
      await app.close();
    }
  });

  it('rate limits repeated login attempts', async () => {
    const app = await makeTestApp();
    try {
      let lastStatus = 0;
      for (let i = 0; i < 11; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/staff/login',
          headers: { origin: ALLOWED_ORIGIN },
          payload: { identifier: ownerAEmail, password: 'WrongPassword123!' },
        });
        lastStatus = res.statusCode;
      }
      expect(lastStatus).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('restricted app DB role can INSERT/SELECT audit_logs but CANNOT UPDATE or DELETE them', async () => {
    const tempRole = `zip_audit_ro_test_${suffix}`;
    try {
      await adminPrisma.$executeRawUnsafe(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${tempRole}') THEN
            CREATE ROLE "${tempRole}" NOLOGIN;
          END IF;
        END $$;
      `);
      await adminPrisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${tempRole}";`);
      await adminPrisma.$executeRawUnsafe(
        `GRANT SELECT, INSERT ON TABLE audit_logs TO "${tempRole}";`,
      );
      await adminPrisma.$executeRawUnsafe(
        `GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO "${tempRole}";`,
      );

      // INSERT + SELECT succeed under restricted role
      const inserted = await adminPrisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE "${tempRole}";`);
        const row = await tx.auditLog.create({
          data: {
            cafeId: cafeAId,
            action: 'test.immutable_check',
            entityType: 'test',
          },
        });
        const fetched = await tx.auditLog.findUnique({ where: { id: row.id } });
        expect(fetched).not.toBeNull();
        return row;
      });

      // UPDATE must fail with permission denied
      await expect(
        adminPrisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE "${tempRole}";`);
          await tx.$executeRaw`UPDATE audit_logs SET action = 'tampered' WHERE id = ${inserted.id}`;
        }),
      ).rejects.toThrow(/permission denied/i);

      // DELETE must fail with permission denied
      await expect(
        adminPrisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE "${tempRole}";`);
          await tx.$executeRaw`DELETE FROM audit_logs WHERE id = ${inserted.id}`;
        }),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await adminPrisma.auditLog.deleteMany({ where: { cafeId: cafeAId, action: 'test.immutable_check' } });
      await adminPrisma.$executeRawUnsafe(`REVOKE ALL ON TABLE audit_logs FROM "${tempRole}";`).catch(() => { });
      await adminPrisma.$executeRawUnsafe(`REVOKE ALL ON SEQUENCE audit_logs_id_seq FROM "${tempRole}";`).catch(() => { });
      await adminPrisma.$executeRawUnsafe(`REVOKE USAGE ON SCHEMA public FROM "${tempRole}";`).catch(() => { });
      await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempRole}";`).catch(() => { });
    }
  });

  it('no password, reset token, session token, or cookie appears in logs', async () => {
    let rawLogs = '';
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        rawLogs += chunk.toString();
        cb();
      },
    });
    const app = await makeTestApp(sink);
    const originalManager = await prisma.user.findUniqueOrThrow({
      where: { id: managerAUserId },
      select: { passwordHash: true },
    });
    try {
      const sessionCookie = await loginAs(app, ownerAEmail, ownerAPassword);
      const issueRes = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/members/${managerAUserId}/password-reset-token`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: sessionCookie },
      });
      const resetToken = issueRes.json().data.resetToken as string;
      const newPass = `MgrReset!${suffix}-42`;
      const confirmRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/password-reset/confirm',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { token: resetToken, newPassword: newPass },
      });
      expect(confirmRes.statusCode).toBe(200);

      for (const secret of [ownerAPassword, sessionCookie, resetToken, newPass, 'zip_staff=']) {
        expect(rawLogs).not.toContain(secret);
      }
    } finally {
      // Restore managerA's password so subsequent tests in this suite can log in cleanly.
      await prisma.user.update({
        where: { id: managerAUserId },
        data: { passwordHash: originalManager.passwordHash },
      });
      await app.close();
    }
  });

  it('setup:cafe and recover:owner CLIs work cleanly against zip_test without default passwords', async () => {
    const cliSlug = `cli-cafe-${suffix}`;
    const cliEmail = `cli-owner-${suffix}@test.local`;
    const cliCode = 'C9';
    const cliPass = `CliOwner!${suffix}-pw`;

    const setupOut = await execFileAsync(
      process.execPath,
      [
        'node_modules/tsx/dist/cli.mjs',
        'src/cli/setup-cafe.ts',
        '--name',
        'CLI Test Cafe',
        '--slug',
        cliSlug,
        '--cafe-code',
        cliCode,
        '--owner-name',
        'CLI Owner',
        '--owner-email',
        cliEmail,
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: testDbUrl,
          SETUP_OWNER_PASSWORD: cliPass,
        },
      },
    );
    expect(setupOut.stdout).toContain('Cafe initialized successfully.');
    expect(setupOut.stdout).not.toContain(cliPass);

    const createdCafe = await prisma.cafe.findUnique({ where: { slug: cliSlug } });
    const createdOwner = await prisma.user.findUnique({ where: { email: cliEmail } });
    expect(createdCafe).not.toBeNull();
    expect(createdOwner).not.toBeNull();
    createdCafeIds.push(createdCafe!.id);
    createdUserIds.push(createdOwner!.id);

    const recoverOut = await execFileAsync(
      process.execPath,
      ['node_modules/tsx/dist/cli.mjs', 'src/cli/recover-owner.ts', '--email', cliEmail],
      {
        env: {
          ...process.env,
          DATABASE_URL: testDbUrl,
        },
      },
    );
    expect(recoverOut.stdout).toContain('Owner recovery token issued');
    expect(recoverOut.stdout).not.toContain(cliPass);
  });

  it('prevents removing the last active OWNER, including under simultaneous requests', async () => {
    const app = await makeTestApp();
    const localSuffix = randomUUID().slice(0, 6);
    const email1 = `co-owner1-${localSuffix}@test.local`;
    const email2 = `co-owner2-${localSuffix}@test.local`;
    const pw = `CoOwner!${localSuffix}-pw`;
    let localCafeId: string | undefined;
    const localUsers: string[] = [];

    try {
      const cafe = await prisma.cafe.create({
        data: { slug: `last-owner-${localSuffix}`, name: 'Last Owner Cafe', invoiceCafeCode: 'L1' },
      });
      localCafeId = cafe.id;
      const hash = await hashPassword(pw);
      const u1 = await prisma.user.create({ data: { email: email1, fullName: 'O1', passwordHash: hash } });
      const u2 = await prisma.user.create({ data: { email: email2, fullName: 'O2', passwordHash: hash } });
      localUsers.push(u1.id, u2.id);
      const m1 = await prisma.cafeMembership.create({ data: { cafeId: cafe.id, userId: u1.id, role: 'OWNER' } });
      const m2 = await prisma.cafeMembership.create({ data: { cafeId: cafe.id, userId: u2.id, role: 'OWNER' } });

      // Simultaneous mutual demotion at service layer verifies the PostgreSQL FOR UPDATE row lock directly:
      // exactly ONE succeeds and ONE throws 409 LAST_ACTIVE_OWNER_REQUIRED!
      const [r1, r2] = await Promise.allSettled([
        updateCafeMember(
          prisma,
          {
            sessionId: randomUUID(),
            userId: u1.id,
            email: email1,
            phoneNormalized: null,
            fullName: 'O1',
            activeCafeId: cafe.id,
            role: 'OWNER',
            permissionsJson: {},
          },
          m2.id,
          { role: 'MANAGER' },
        ),
        updateCafeMember(
          prisma,
          {
            sessionId: randomUUID(),
            userId: u2.id,
            email: email2,
            phoneNormalized: null,
            fullName: 'O2',
            activeCafeId: cafe.id,
            role: 'OWNER',
            permissionsJson: {},
          },
          m1.id,
          { isActive: false },
        ),
      ]);

      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect((rejected[0]!.reason as { statusCode?: number; code?: string }).statusCode).toBe(409);
      expect((rejected[0]!.reason as { code?: string }).code).toBe('LAST_ACTIVE_OWNER_REQUIRED');

      const activeOwners = await prisma.cafeMembership.count({
        where: { cafeId: cafe.id, role: 'OWNER', isActive: true },
      });
      expect(activeOwners).toBe(1);
    } finally {
      await app.close();
      if (localCafeId) {
        await adminPrisma.staffSession.deleteMany({ where: { userId: { in: localUsers } } });
        await adminPrisma.auditLog.deleteMany({ where: { cafeId: localCafeId } });
        await adminPrisma.cafeMembership.deleteMany({ where: { cafeId: localCafeId } });
        await adminPrisma.user.deleteMany({ where: { id: { in: localUsers } } });
        await adminPrisma.cafe.deleteMany({ where: { id: localCafeId } });
      }
    }
  });

  it('issuing or using a reset token invalidates all other tokens and rechecks multi-cafe rule on use', async () => {
    const app = await makeTestApp();
    try {
      const ownerAToken = await loginAs(app, ownerAEmail, ownerAPassword);
      const baristaToken1 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/members/${baristaAUserId}/password-reset-token`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerAToken },
      });
      expect(baristaToken1.statusCode).toBe(201);
      const tok1 = baristaToken1.json().data.resetToken as string;

      // Issuing token 2 MUST invalidate token 1 immediately.
      const baristaToken2 = await app.inject({
        method: 'POST',
        url: `/api/v1/staff/members/${baristaAUserId}/password-reset-token`,
        headers: { origin: ALLOWED_ORIGIN },
        cookies: { zip_staff: ownerAToken },
      });
      expect(baristaToken2.statusCode).toBe(201);
      const tok2 = baristaToken2.json().data.resetToken as string;

      const useOldRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/password-reset/confirm',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { token: tok1, newPassword: `TryOldTok!${suffix}-99` },
      });
      expect(useOldRes.statusCode).toBe(400);

      // Now add user to Cafe B AFTER token 2 was issued -> consuming token 2 MUST fail 403!
      const addedB = await prisma.cafeMembership.create({
        data: { cafeId: cafeBId, userId: baristaAUserId, role: 'BARISTA_STAFF' },
      });
      try {
        const useCrossRes = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/staff/password-reset/confirm',
          headers: { origin: ALLOWED_ORIGIN },
          payload: { token: tok2, newPassword: `TryCross!${suffix}-99` },
        });
        expect(useCrossRes.statusCode).toBe(403);
        expect(useCrossRes.json().error.code).toBe('MULTI_CAFE_USER_RESET_FORBIDDEN');
      } finally {
        await prisma.cafeMembership.delete({ where: { id: addedB.id } });
      }
    } finally {
      await app.close();
    }
  });

  it('login rate limit scopes by account+IP so one account does not lock out another on same cafe IP', async () => {
    const app = await makeTestApp();
    try {
      // Exhaust login attempts for wrong account A on shared cafe IP
      for (let i = 0; i < 11; i++) {
        await app.inject({
          method: 'POST',
          url: '/api/v1/auth/staff/login',
          headers: { origin: ALLOWED_ORIGIN },
          payload: { identifier: `mistype-${suffix}@test.local`, password: 'WrongPassword123!' },
        });
      }
      // Different valid account on the exact same cafe IP MUST still succeed!
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { identifier: ownerAEmail, password: ownerAPassword },
      });
      expect(okRes.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('signed-in rate limit scopes by session token rather than shared IP', async () => {
    const app = await makeTestApp(undefined, true);
    try {
      const ownerToken = await loginAs(app, ownerAEmail, ownerAPassword);
      const managerToken = await loginAs(app, managerAEmail, managerAPassword);

      // Exhaust Owner's session budget (global limit 120/min)
      for (let i = 0; i < 121; i++) {
        await app.inject({
          method: 'GET',
          url: '/api/v1/auth/staff/me',
          cookies: { zip_staff: ownerToken },
        });
      }
      // Owner is now rate-limited...
      const ownerLimited = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/me',
        cookies: { zip_staff: ownerToken },
      });
      expect(ownerLimited.statusCode).toBe(429);

      // ...but Manager on the SAME cafe IP is NOT rate-limited!
      const mgrOk = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/me',
        cookies: { zip_staff: managerToken },
      });
      expect(mgrOk.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('real zip_app runtime DB connection cannot UPDATE or DELETE audit_logs', async () => {
    // Expects TEST_DATABASE_URL to connect as the non-superuser zip_app role!
    const currentUser = await prisma.$queryRaw<Array<{ current_user: string }>>`SELECT current_user`;
    expect(currentUser[0]?.current_user).toBe('zip_app');

    const inserted = await prisma.auditLog.create({
      data: {
        cafeId: cafeAId,
        action: 'test.real_zip_app_check',
        entityType: 'test',
      },
    });

    await expect(
      prisma.$executeRaw`UPDATE audit_logs SET action = 'tampered' WHERE id = ${inserted.id}`,
    ).rejects.toThrow(/permission denied/i);

    await expect(
      prisma.$executeRaw`DELETE FROM audit_logs WHERE id = ${inserted.id}`,
    ).rejects.toThrow(/permission denied/i);
  });
});
