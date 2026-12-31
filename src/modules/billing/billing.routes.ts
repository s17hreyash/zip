import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError, type CustomerAuthContext, type StaffAuthContext } from '../../shared/types.js';
import { authenticateStaffToken } from '../auth/auth.service.js';
import { buildRequireStaffAuth, getStaffCookieName } from '../auth/middleware.js';
import { requirePermission } from '../auth/rbac.js';
import { getCustomerCookieName } from '../customers/customers.routes.js';
import { authenticateCustomerToken } from '../customers/customers.service.js';
import {
  applyOrderDiscount,
  applyTableSessionDiscount,
  closeDayEnd,
  getDayEndPreview,
  getOrderUpiQr,
  getTableSessionUpiQr,
  getTablesOverview,
  issueOrderInvoice,
  issueTableSessionInvoice,
  listTableSessions,
  moveTableSession,
  prepareOrderPrint,
  prepareTableSessionKotPrint,
  prepareTableSessionLastKotReprint,
  prepareTableSessionPrint,
  recordOrderPayment,
  recordRefund,
  recordTableSessionPayment,
  settleOrder,
  settleTableSession,
  verifyPayment,
  waiveOrderBalance,
  waiveTableSessionBalance,
} from './billing.service.js';

const uuidSchema = z.string().uuid();

const discountSchema = z
  .object({
    discountType: z.enum(['FLAT_PAISE', 'PERCENT_BPS']),
    discountValue: z.number().int().min(0).max(100_000_000),
    reason: z.string().trim().max(300).default(''),
  })
  .strict();

const recordPaymentSchema = z
  .object({
    method: z.enum(['CASH', 'UPI', 'CARD']),
    amountPaise: z.number().int().positive().max(100_000_000),
    status: z.enum(['PAID', 'PENDING_VERIFICATION']).optional(),
    upiReference: z.string().trim().max(64).optional(),
    cardConfirmed: z.boolean().optional(),
  })
  .strict();

const verifyPaymentSchema = z
  .object({
    status: z.enum(['PAID', 'FAILED']),
    upiReference: z.string().trim().max(64).optional(),
  })
  .strict();

const waiveSchema = z
  .object({
    reason: z.string().trim().min(1).max(300),
  })
  .strict();

const refundSchema = z
  .object({
    amountPaise: z.number().int().positive().max(100_000_000),
    method: z.enum(['CASH', 'UPI', 'CARD']),
    reference: z.string().trim().max(64).optional(),
    reason: z.string().trim().min(1).max(300),
  })
  .strict();

const issueInvoiceSchema = z
  .object({
    deviceId: z.string().uuid().optional(),
  })
  .strict()
  .optional();

const dayEndCloseSchema = z
  .object({
    countedCashPaise: z.number().int().min(0).max(100_000_000),
    unsyncedBillsReportedCount: z.number().int().min(0).max(100_000).optional(),
    overrideReason: z.string().trim().max(300).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

function requireIdempotencyKey(req: FastifyRequest): string {
  const raw = req.headers['idempotency-key'];
  if (typeof raw !== 'string' || !uuidSchema.safeParse(raw).success) {
    throw new AppError(
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'A valid UUID Idempotency-Key header is required.',
    );
  }
  return raw;
}

export async function registerBillingRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: { prisma: PrismaClient; cookieSecure: boolean },
) {
  const requireStaffAuth = buildRequireStaffAuth(deps.prisma, deps.cookieSecure);
  const staffCookieName = getStaffCookieName(deps.cookieSecure);
  const customerCookieName = getCustomerCookieName(deps.cookieSecure);

  async function resolveStaffOrCustomer(
    req: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<{ staffAuth?: StaffAuthContext; customerAuth?: CustomerAuthContext }> {
    const rawStaff = req.cookies[staffCookieName];
    if (rawStaff) {
      const staff = await authenticateStaffToken(deps.prisma, rawStaff);
      if (staff && !staff.invitationsOnly) {
        return { staffAuth: staff };
      }
    }
    const rawCustomer = req.cookies[customerCookieName];
    if (rawCustomer) {
      const customer = await authenticateCustomerToken(deps.prisma, rawCustomer);
      if (customer) {
        return { customerAuth: customer };
      }
    }
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  }

  // --- Standalone Order Billing ---

  app.post(
    '/api/v1/staff/orders/:id/discount',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: uuidSchema }).safeParse(req.params);
      const body = discountSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid discount payload.');
      }
      const data = await applyOrderDiscount(deps.prisma, req.staffAuth!, params.data.id, body.data);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/payments',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const idempotencyKey = requireIdempotencyKey(req);
      const params = z.object({ id: uuidSchema }).safeParse(req.params);
      const body = recordPaymentSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid payment payload.');
      }
      const result = await recordOrderPayment(deps.prisma, req.staffAuth!, params.data.id, {
        idempotencyKey,
        ...body.data,
      });
      return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/waive',
    { preHandler: [requireStaffAuth, requirePermission('payment.waive')] },
    async (req, reply) => {
      const params = z.object({ id: uuidSchema }).safeParse(req.params);
      const body = waiveSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid waive payload.');
      }
      const data = await waiveOrderBalance(
        deps.prisma,
        req.staffAuth!,
        params.data.id,
        body.data.reason,
      );
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/invoice',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: uuidSchema }).safeParse(req.params);
      const body = issueInvoiceSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid invoice request.');
      }
      const result = await issueOrderInvoice(
        deps.prisma,
        req.staffAuth!,
        params.data.id,
        body.data?.deviceId,
      );
      return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
    },
  );

  app.get('/api/v1/staff/orders/:id/upi-qr', async (req, reply) => {
    const caller = await resolveStaffOrCustomer(req, reply);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    if (!params.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order id.');
    }
    const data = await getOrderUpiQr(deps.prisma, caller, params.data.id);
    return reply.code(200).send({ data, meta: { requestId: req.id } });
  });

  // --- Table Session Consolidated Billing ---

  app.get(
    '/api/v1/staff/table-sessions',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const query = z
        .object({
          unpaidOnly: z.enum(['true', 'false']).optional(),
        })
        .safeParse(req.query);
      if (!query.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid query parameter.');
      }
      const sessions = await listTableSessions(deps.prisma, req.staffAuth!, {
        unpaidOnly: query.data.unpaidOnly === 'true',
      });
      return reply.code(200).send({
        data: { sessions },
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/discount',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = discountSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid session discount payload.');
      }
      const data = await applyTableSessionDiscount(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
        body.data,
      );
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/payments',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const idempotencyKey = requireIdempotencyKey(req);
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = recordPaymentSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid session payment payload.');
      }
      const result = await recordTableSessionPayment(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
        { idempotencyKey, ...body.data },
      );
      return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/waive',
    { preHandler: [requireStaffAuth, requirePermission('payment.waive')] },
    async (req, reply) => {
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = waiveSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid session waive payload.');
      }
      const data = await waiveTableSessionBalance(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
        body.data.reason,
      );
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/bill',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      requireIdempotencyKey(req);
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = issueInvoiceSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table session bill request.');
      }
      const result = await issueTableSessionInvoice(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
        body.data?.deviceId,
      );
      return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
    },
  );

  app.get('/api/v1/staff/table-sessions/:sessionId/upi-qr', async (req, reply) => {
    const caller = await resolveStaffOrCustomer(req, reply);
    const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
    if (!params.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table session id.');
    }
    const data = await getTableSessionUpiQr(deps.prisma, caller, params.data.sessionId);
    return reply.code(200).send({ data, meta: { requestId: req.id } });
  });

  // --- Payment Verification & Refunds ---

  app.post(
    '/api/v1/staff/payments/:paymentId/verify',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ paymentId: uuidSchema }).safeParse(req.params);
      const body = verifyPaymentSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid verify payload.');
      }
      const data = await verifyPayment(deps.prisma, req.staffAuth!, params.data.paymentId, body.data);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/payments/:paymentId/refunds',
    { preHandler: [requireStaffAuth, requirePermission('payment.refund')] },
    async (req, reply) => {
      const params = z.object({ paymentId: uuidSchema }).safeParse(req.params);
      const body = refundSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid refund payload.');
      }
      const data = await recordRefund(deps.prisma, req.staffAuth!, params.data.paymentId, body.data);
      return reply.code(201).send({ data, meta: { requestId: req.id } });
    },
  );

  // --- Day-End Closing ---

  app.get(
    '/api/v1/staff/tables/overview',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const tables = await getTablesOverview(deps.prisma, req.staffAuth!);
      return reply.code(200).send({ data: { tables }, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/settle',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const idempotencyKey = requireIdempotencyKey(req);
      const params = z.object({ id: uuidSchema }).safeParse(req.params);
      const body = z
        .object({
          method: z.enum(['CASH', 'UPI', 'CARD']),
          upiConfirmed: z.boolean().optional(),
          cardConfirmed: z.boolean().optional(),
          upiReference: z.string().trim().max(64).optional(),
          deviceId: uuidSchema.optional(),
          amountPaise: z.number().int().positive().max(100_000_000).optional(),
          expectedTotalPaise: z.number().int().min(0).max(100_000_000).optional(),
          expectedRemainingPaise: z.number().int().min(0).max(100_000_000).optional(),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid settle payload.');
      }
      const result = await settleOrder(deps.prisma, req.staffAuth!, params.data.id, {
        idempotencyKey,
        ...body.data,
      });
      return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/settle',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const idempotencyKey = requireIdempotencyKey(req);
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = z
        .object({
          method: z.enum(['CASH', 'UPI', 'CARD']),
          upiConfirmed: z.boolean().optional(),
          cardConfirmed: z.boolean().optional(),
          upiReference: z.string().trim().max(64).optional(),
          deviceId: uuidSchema.optional(),
          amountPaise: z.number().int().positive().max(100_000_000).optional(),
          expectedTotalPaise: z.number().int().min(0).max(100_000_000).optional(),
          expectedRemainingPaise: z.number().int().min(0).max(100_000_000).optional(),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid session settle payload.');
      }
      const result = await settleTableSession(deps.prisma, req.staffAuth!, params.data.sessionId, {
        idempotencyKey,
        ...body.data,
      });
      return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/print',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: uuidSchema }).safeParse(req.params);
      const body = z
        .object({
          type: z.enum(['RECEIPT', 'KOT']),
          paperWidthMm: z.union([z.literal(58), z.literal(80)]).default(80),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid print payload.');
      }
      const data = await prepareOrderPrint(deps.prisma, req.staffAuth!, params.data.id, body.data);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/print-kot',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = z
        .object({
          paperWidthMm: z.union([z.literal(58), z.literal(80)]).default(80),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table KOT print payload.');
      }
      const data = await prepareTableSessionKotPrint(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
        body.data,
      );
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/reprint-last-kot',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = z
        .object({
          paperWidthMm: z.union([z.literal(58), z.literal(80)]).default(80),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table KOT reprint payload.');
      }
      const data = await prepareTableSessionLastKotReprint(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
        body.data,
      );
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/move',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = z
        .object({
          targetTableId: uuidSchema,
          reason: z.string().trim().max(200).optional(),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table move payload.');
      }
      const data = await moveTableSession(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
        body.data,
      );
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/print',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ sessionId: uuidSchema }).safeParse(req.params);
      const body = z
        .object({
          paperWidthMm: z.union([z.literal(58), z.literal(80)]).default(80),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid session print payload.');
      }
      const data = await prepareTableSessionPrint(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
        body.data,
      );
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.get(
    '/api/v1/staff/day-end/:businessDate',
    { preHandler: [requireStaffAuth, requirePermission('day_end.close')] },
    async (req, reply) => {
      const params = z.object({ businessDate: z.string().min(10).max(10) }).safeParse(req.params);
      const query = z
        .object({
          unsyncedBillsReportedCount: z.coerce.number().int().min(0).max(100_000).optional(),
        })
        .safeParse(req.query);
      if (!params.success || !query.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid day-end preview request.');
      }
      const data = await getDayEndPreview(
        deps.prisma,
        req.staffAuth!,
        params.data.businessDate,
        query.data.unsyncedBillsReportedCount ?? 0,
      );
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/day-end/:businessDate/close',
    { preHandler: [requireStaffAuth, requirePermission('day_end.close')] },
    async (req, reply) => {
      const params = z.object({ businessDate: z.string().min(10).max(10) }).safeParse(req.params);
      const body = dayEndCloseSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid day-end close payload.');
      }
      const data = await closeDayEnd(deps.prisma, req.staffAuth!, params.data.businessDate, {
        countedCashPaise: body.data.countedCashPaise,
        ...(body.data.unsyncedBillsReportedCount !== undefined
          ? { unsyncedBillsReportedCount: body.data.unsyncedBillsReportedCount }
          : {}),
        overrideReason: body.data.overrideReason,
        notes: body.data.notes,
      });
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );
}
