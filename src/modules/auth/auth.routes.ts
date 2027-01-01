import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../../shared/types.js';
import { listAuditLogs } from '../audit/audit.service.js';
import {
  authenticateStaffToken,
  confirmPasswordReset,
  getStaffMe,
  inviteCafeMember,
  issueStaffPasswordResetToken,
  listCafeMembers,
  listPendingInvitations,
  loginStaff,
  logoutStaff,
  resetMemberOfflinePinLock,
  respondToInvitation,
  setMyOfflinePin,
  switchStaffCafe,
  syncDeviceOfflineAuth,
  updateCafeMember,
  type AuthConfig,
} from './auth.service.js';
import { requirePermission } from './rbac.js';

export interface AuthRoutesDeps {
  prisma: PrismaClient;
  authConfig: AuthConfig;
  cookieSecure: boolean;
}

const loginSchema = z
  .object({
    identifier: z.string().trim().min(3).max(200),
    password: z.string().min(1).max(200),
  })
  .strict();

const switchCafeSchema = z
  .object({
    cafeId: z.string().uuid(),
  })
  .strict();

const inviteMemberSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(200),
    fullName: z.string().trim().min(2).max(120),
    role: z.enum(['OWNER', 'MANAGER', 'BARISTA_STAFF']),
    permissionsJson: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const updateMemberSchema = z
  .object({
    role: z.enum(['OWNER', 'MANAGER', 'BARISTA_STAFF']).optional(),
    isActive: z.boolean().optional(),
    permissionsJson: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const confirmResetSchema = z
  .object({
    token: z.string().min(20).max(200),
    newPassword: z.string().min(10, 'Password must be at least 10 characters').max(200),
  })
  .strict();

const offlinePinSchema = z
  .object({
    pin: z.string().regex(/^\d{6}$/, 'Offline PIN must be exactly 6 digits.'),
  })
  .strict();

const syncDeviceAuthSchema = z
  .object({
    cachedUsers: z
      .array(
        z
          .object({
            userId: z.string().uuid(),
            pinVersion: z.number().int().min(1),
          })
          .strict(),
      )
      .max(200)
      .optional(),
  })
  .strict();

export function getStaffCookieName(cookieSecure: boolean): string {
  return cookieSecure ? '__Host-zip_staff' : 'zip_staff';
}

export async function registerAuthRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: AuthRoutesDeps,
) {
  const cookieName = getStaffCookieName(deps.cookieSecure);

  // Per-IP ceiling across all accounts on login (high enough for a busy cafe, blocks password spraying).
  const loginIpMax = deps.authConfig.loginIpMaxPerMin ?? 60;
  const loginIpBuckets = new Map<string, { count: number; resetAt: number }>();

  async function enforceLoginIpCeiling(req: FastifyRequest, _reply: FastifyReply) {
    const now = Date.now();
    const existing = loginIpBuckets.get(req.ip);
    if (!existing || existing.resetAt <= now) {
      // Opportunistically prune expired buckets if map grows.
      if (loginIpBuckets.size > 1024) {
        for (const [k, v] of loginIpBuckets) {
          if (v.resetAt <= now) loginIpBuckets.delete(k);
        }
      }
      loginIpBuckets.set(req.ip, { count: 1, resetAt: now + 60_000 });
      return;
    }
    existing.count += 1;
    if (existing.count > loginIpMax) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many login attempts from this address. Please try again shortly.');
    }
  }

  async function requireStaffSession(req: FastifyRequest, _reply: FastifyReply) {
    const rawCookie = req.cookies[cookieName];
    if (!rawCookie) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    }
    const auth = await authenticateStaffToken(deps.prisma, rawCookie);
    if (!auth) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Session is invalid or expired.');
    }
    req.staffAuth = auth;
  }

  async function requireStaffAuth(req: FastifyRequest, reply: FastifyReply) {
    await requireStaffSession(req, reply);
    if (req.staffAuth?.invitationsOnly) {
      throw new AppError(
        403,
        'INVITATION_ACCEPTANCE_REQUIRED',
        'Please accept a pending cafe invitation before accessing staff features.',
      );
    }
  }

  app.post(
    '/api/v1/auth/staff/login',
    {
      preValidation: [enforceLoginIpCeiling],
      config: {
        rateLimit: {
          hook: 'preValidation', // req.body must be parsed so keyGenerator can read identifier!
          max: 10,
          timeWindow: '1 minute',
          // Scope login limits by (IP + account) so one mistyping user does not lock out the whole cafe Wi-Fi.
          keyGenerator: (req) => {
            const body = req.body as { identifier?: unknown } | undefined;
            const ident =
              typeof body?.identifier === 'string'
                ? body.identifier.trim().toLowerCase().slice(0, 120)
                : 'unknown';
            return `login:${req.ip}:${ident}`;
          },
        },
      },
    },
    async (req, reply) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid login request.');
      }

      const result = await loginStaff(deps.prisma, deps.authConfig, parsed.data);
      reply.setCookie(cookieName, result.rawToken, {
        httpOnly: true,
        secure: deps.cookieSecure,
        sameSite: 'lax',
        path: '/',
        expires: result.expiresAt,
      });

      return reply.code(200).send({
        data: {
          user: result.user,
          activeCafe: result.activeCafe,
          role: result.role,
          authorizedCafes: result.authorizedCafes,
        },
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/auth/staff/logout',
    { preHandler: [requireStaffSession] },
    async (req, reply) => {
      await logoutStaff(deps.prisma, req.staffAuth!);
      reply.clearCookie(cookieName, {
        httpOnly: true,
        secure: deps.cookieSecure,
        sameSite: 'lax',
        path: '/',
      });
      return reply.code(200).send({
        data: { loggedOut: true },
        meta: { requestId: req.id },
      });
    },
  );

  app.get(
    '/api/v1/auth/staff/me',
    { preHandler: [requireStaffSession] },
    async (req, reply) => {
      const me = await getStaffMe(deps.prisma, req.staffAuth!);
      return reply.code(200).send({
        data: me,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/auth/staff/switch-cafe',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const parsed = switchCafeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid cafeId.');
      }
      const switched = await switchStaffCafe(deps.prisma, req.staffAuth!, parsed.data.cafeId);
      return reply.code(200).send({
        data: switched,
        meta: { requestId: req.id },
      });
    },
  );

  // Pending invitations for the signed-in staff user (existing accounts invited by another cafe)
  app.get(
    '/api/v1/auth/staff/invitations',
    { preHandler: [requireStaffSession] },
    async (req, reply) => {
      const invitations = await listPendingInvitations(deps.prisma, req.staffAuth!.userId);
      return reply.code(200).send({
        data: { invitations },
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/auth/staff/invitations/:id/accept',
    { preHandler: [requireStaffSession] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid invitation id.');
      }
      const result = await respondToInvitation(deps.prisma, req.staffAuth!, params.data.id, 'ACCEPT');
      return reply.code(200).send({
        data: result,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/auth/staff/invitations/:id/decline',
    { preHandler: [requireStaffSession] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid invitation id.');
      }
      const result = await respondToInvitation(deps.prisma, req.staffAuth!, params.data.id, 'DECLINE');
      return reply.code(200).send({
        data: result,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/members',
    { preHandler: [requireStaffAuth, requirePermission('staff.members.manage')] },
    async (req, reply) => {
      const parsed = inviteMemberSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid staff invite payload.');
      }
      const inviteInput = {
        email: parsed.data.email,
        fullName: parsed.data.fullName,
        role: parsed.data.role,
        ...(parsed.data.permissionsJson !== undefined
          ? { permissionsJson: parsed.data.permissionsJson }
          : {}),
      };
      const invited = await inviteCafeMember(
        deps.prisma,
        deps.authConfig,
        req.staffAuth!,
        inviteInput,
      );
      return reply.code(201).send({
        data: invited,
        meta: { requestId: req.id },
      });
    },
  );

  app.get(
    '/api/v1/staff/members',
    { preHandler: [requireStaffAuth, requirePermission('staff.members.read')] },
    async (req, reply) => {
      const members = await listCafeMembers(deps.prisma, req.staffAuth!.activeCafeId);
      return reply.code(200).send({
        data: { members },
        meta: { requestId: req.id },
      });
    },
  );

  app.patch(
    '/api/v1/staff/members/:id',
    { preHandler: [requireStaffAuth, requirePermission('staff.members.manage')] },
    async (req, reply) => {
      const paramsParsed = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const bodyParsed = updateMemberSchema.safeParse(req.body);
      if (!paramsParsed.success || !bodyParsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid member update payload.');
      }

      const updateInput = {
        ...(bodyParsed.data.role !== undefined ? { role: bodyParsed.data.role } : {}),
        ...(bodyParsed.data.isActive !== undefined ? { isActive: bodyParsed.data.isActive } : {}),
        ...(bodyParsed.data.permissionsJson !== undefined
          ? { permissionsJson: bodyParsed.data.permissionsJson }
          : {}),
      };
      const updated = await updateCafeMember(
        deps.prisma,
        req.staffAuth!,
        paramsParsed.data.id,
        updateInput,
      );
      return reply.code(200).send({
        data: updated,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/members/:userId/password-reset-token',
    {
      preHandler: [requireStaffAuth, requirePermission('staff.password_reset.issue')],
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const paramsParsed = z.object({ userId: z.string().uuid() }).safeParse(req.params);
      if (!paramsParsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid userId.');
      }
      const issued = await issueStaffPasswordResetToken(
        deps.prisma,
        deps.authConfig,
        req.staffAuth!,
        paramsParsed.data.userId,
      );
      return reply.code(201).send({
        data: issued,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/auth/staff/password-reset/confirm',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const parsed = confirmResetSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid password reset request.');
      }
      await confirmPasswordReset(deps.prisma, parsed.data.token, parsed.data.newPassword);
      return reply.code(200).send({
        data: { reset: true },
        meta: { requestId: req.id },
      });
    },
  );

  app.get(
    '/api/v1/staff/audit-logs',
    { preHandler: [requireStaffAuth, requirePermission('audit_logs.read')] },
    async (req, reply) => {
      const queryParsed = z
        .object({
          limit: z.coerce.number().int().min(1).max(100).optional(),
          cursor: z.string().regex(/^\d+$/).optional(),
        })
        .safeParse(req.query);
      if (!queryParsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid pagination query.');
      }
      const logs = await listAuditLogs(
        deps.prisma,
        req.staffAuth!.activeCafeId,
        queryParsed.data.limit,
        queryParsed.data.cursor ? BigInt(queryParsed.data.cursor) : undefined,
      );
      return reply.code(200).send({
        data: { logs },
        meta: { requestId: req.id },
      });
    },
  );

  // M8.1: Offline 6-digit staff PIN setup, lock reset, and device sync-auth
  app.post(
    '/api/v1/staff/me/offline-pin',
    {
      preHandler: [requireStaffAuth],
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const parsed = offlinePinSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Offline PIN must be exactly 6 digits.');
      }
      const result = await setMyOfflinePin(deps.prisma, req.staffAuth!, parsed.data.pin);
      return reply.code(200).send({
        data: result,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/memberships/:userId/reset-pin-lock',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const paramsParsed = z.object({ userId: z.string().uuid() }).safeParse(req.params);
      if (!paramsParsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid userId.');
      }
      const result = await resetMemberOfflinePinLock(
        deps.prisma,
        req.staffAuth!,
        paramsParsed.data.userId,
      );
      return reply.code(200).send({
        data: result,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/devices/:deviceId/sync-auth',
    {
      preHandler: [requireStaffAuth],
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const paramsParsed = z.object({ deviceId: z.string().uuid() }).safeParse(req.params);
      const bodyParsed = syncDeviceAuthSchema.safeParse(req.body ?? {});
      if (!paramsParsed.success || !bodyParsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid sync-auth request.');
      }
      const result = await syncDeviceOfflineAuth(
        deps.prisma,
        req.staffAuth!,
        paramsParsed.data.deviceId,
        bodyParsed.data.cachedUsers ?? [],
      );
      return reply.code(200).send({
        data: result,
        meta: { requestId: req.id },
      });
    },
  );
}
