import type { PrismaClient } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../../shared/types.js';
import { authenticateStaffToken } from './auth.service.js';

export function getStaffCookieName(cookieSecure: boolean): string {
  return cookieSecure ? '__Host-zip_staff' : 'zip_staff';
}

export function buildRequireStaffAuth(prisma: PrismaClient, cookieSecure: boolean) {
  const cookieName = getStaffCookieName(cookieSecure);
  return async function requireStaffAuth(req: FastifyRequest, _reply: FastifyReply) {
    const rawCookie = req.cookies[cookieName];
    if (!rawCookie) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    }
    const auth = await authenticateStaffToken(prisma, rawCookie);
    if (!auth) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Session is invalid or expired.');
    }
    req.staffAuth = auth;
  };
}
