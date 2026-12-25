import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPassword, hashToken } from '../src/shared/crypto.js';
import { createPrismaClient } from '../src/shared/db.js';
import { loadDotEnvIfPresent } from '../src/shared/env.js';
import { createLogger } from '../src/shared/logger.js';

const execFileAsync = promisify(execFile);

loadDotEnvIfPresent('.env');

const testDbUrl = process.env.TEST_DATABASE_URL ?? '';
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
    if (!testDbUrl) {
      throw new Error('TEST_DATABASE_URL is not set.');
    }
    prisma = createPrismaClient(testDbUrl);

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
    if (!prisma) return;
    await prisma.passwordResetToken.deleteMany({
      where: { userId: { in: createdUserIds } },
    });
    await prisma.staffSession.deleteMany({
      where: { userId: { in: createdUserIds } },
    });
    await prisma.auditLog.deleteMany({
      where: { cafeId: { in: createdCafeIds } },
    });
    await prisma.cafeMembership.deleteMany({
      where: { cafeId: { in: createdCafeIds } },
    });
    await prisma.device.deleteMany({
      where: { cafeId: { in: createdCafeIds } },
    });
    await prisma.cafeSettings.deleteMany({
      where: { cafeId: { in: createdCafeIds } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: createdUserIds } },
    });
    await prisma.cafe.deleteMany({
      where: { id: { in: createdCafeIds } },
    });
    await prisma.$disconnect();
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
        data: { role: 'BARISTA_STAFF', isActive: true, revokedAt: null },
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
      await prisma.$executeRawUnsafe(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${tempRole}') THEN
            CREATE ROLE "${tempRole}" NOLOGIN;
          END IF;
        END $$;
      `);
      await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${tempRole}";`);
      await prisma.$executeRawUnsafe(
        `GRANT SELECT, INSERT ON TABLE audit_logs TO "${tempRole}";`,
      );
      await prisma.$executeRawUnsafe(
        `GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO "${tempRole}";`,
      );

      // INSERT + SELECT succeed under restricted role
      const inserted = await prisma.$transaction(async (tx) => {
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
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE "${tempRole}";`);
          await tx.$executeRaw`UPDATE audit_logs SET action = 'tampered' WHERE id = ${inserted.id}`;
        }),
      ).rejects.toThrow(/permission denied/i);

      // DELETE must fail with permission denied
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE "${tempRole}";`);
          await tx.$executeRaw`DELETE FROM audit_logs WHERE id = ${inserted.id}`;
        }),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await prisma.auditLog.deleteMany({ where: { cafeId: cafeAId, action: 'test.immutable_check' } });
      await prisma.$executeRawUnsafe(`REVOKE ALL ON TABLE audit_logs FROM "${tempRole}";`).catch(() => {});
      await prisma.$executeRawUnsafe(`REVOKE ALL ON SEQUENCE audit_logs_id_seq FROM "${tempRole}";`).catch(() => {});
      await prisma.$executeRawUnsafe(`REVOKE USAGE ON SCHEMA public FROM "${tempRole}";`).catch(() => {});
      await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempRole}";`).catch(() => {});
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
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/password-reset/confirm',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { token: resetToken, newPassword: newPass },
      });

      for (const secret of [ownerAPassword, sessionCookie, resetToken, newPass, 'zip_staff=']) {
        expect(rawLogs).not.toContain(secret);
      }
    } finally {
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
});
