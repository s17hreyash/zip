import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../../shared/types.js';
import { buildRequireStaffAuth } from '../auth/middleware.js';
import { requirePermission } from '../auth/rbac.js';
import { getDashboardReport, getMonthlyReport } from './reports.service.js';

export async function registerReportRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: { prisma: PrismaClient; cookieSecure: boolean },
) {
  const requireStaffAuth = buildRequireStaffAuth(deps.prisma, deps.cookieSecure);

  app.get(
    '/api/v1/staff/reports/dashboard',
    { preHandler: [requireStaffAuth, requirePermission('reports.read')] },
    async (req, reply) => {
      const query = z
        .object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() })
        .strict()
        .safeParse(req.query);
      if (!query.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'date must use YYYY-MM-DD format.');
      }
      const data = await getDashboardReport(deps.prisma, req.staffAuth!, query.data.date);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.get(
    '/api/v1/staff/reports/monthly',
    { preHandler: [requireStaffAuth, requirePermission('reports.read')] },
    async (req, reply) => {
      const query = z
        .object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() })
        .strict()
        .safeParse(req.query);
      if (!query.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'month must use YYYY-MM format.');
      }
      const data = await getMonthlyReport(deps.prisma, req.staffAuth!, query.data.month);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );
}
