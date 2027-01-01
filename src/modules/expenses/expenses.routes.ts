import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../../shared/types.js';
import { buildRequireStaffAuth } from '../auth/middleware.js';
import { requirePermission } from '../auth/rbac.js';
import {
  cancelExpense,
  cancelVendorBill,
  cancelVendorBillPayment,
  createExpense,
  createExpenseCategory,
  createVendor,
  createVendorBill,
  listExpenseCategories,
  listExpenses,
  listVendorBills,
  listVendors,
  recordVendorBillPayment,
} from './expenses.service.js';

const uuidSchema = z.string().uuid();
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const methodSchema = z.enum(['CASH', 'UPI', 'CARD', 'BANK']);
const amountSchema = z.number().int().positive().max(1_000_000_000);
const cancelSchema = z.object({ reason: z.string().trim().min(2).max(300) }).strict();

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

export async function registerExpenseRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: { prisma: PrismaClient; cookieSecure: boolean },
) {
  const requireStaffAuth = buildRequireStaffAuth(deps.prisma, deps.cookieSecure);
  const guard = [requireStaffAuth, requirePermission('expenses.manage')];

  // Categories
  app.get('/api/v1/staff/expense-categories', { preHandler: guard }, async (req, reply) => {
    const categories = await listExpenseCategories(deps.prisma, req.staffAuth!);
    return reply.code(200).send({ data: { categories }, meta: { requestId: req.id } });
  });

  app.post('/api/v1/staff/expense-categories', { preHandler: guard }, async (req, reply) => {
    const body = z.object({ name: z.string().trim().min(2).max(60) }).strict().safeParse(req.body);
    if (!body.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid category payload.');
    const data = await createExpenseCategory(deps.prisma, req.staffAuth!, body.data);
    return reply.code(201).send({ data, meta: { requestId: req.id } });
  });

  // Expenses
  app.get('/api/v1/staff/expenses', { preHandler: guard }, async (req, reply) => {
    const query = z
      .object({
        from: dateSchema.optional(),
        to: dateSchema.optional(),
        includeCancelled: z.enum(['true', 'false']).optional(),
      })
      .strict()
      .safeParse(req.query);
    if (!query.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid expense filter.');
    const expenses = await listExpenses(deps.prisma, req.staffAuth!, {
      ...(query.data.from ? { from: query.data.from } : {}),
      ...(query.data.to ? { to: query.data.to } : {}),
      includeCancelled: query.data.includeCancelled === 'true',
    });
    return reply.code(200).send({ data: { expenses }, meta: { requestId: req.id } });
  });

  app.post('/api/v1/staff/expenses', { preHandler: guard }, async (req, reply) => {
    const idempotencyKey = requireIdempotencyKey(req);
    const body = z
      .object({
        categoryId: uuidSchema,
        expenseDate: dateSchema,
        amountPaise: amountSchema,
        paymentMethod: methodSchema,
        fromCashDrawer: z.boolean().optional(),
        note: z.string().trim().max(300).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!body.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid expense payload.');
    const result = await createExpense(deps.prisma, req.staffAuth!, {
      idempotencyKey,
      ...body.data,
    });
    return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
  });

  app.post('/api/v1/staff/expenses/:id/cancel', { preHandler: guard }, async (req, reply) => {
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = cancelSchema.safeParse(req.body);
    if (!params.success || !body.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Valid expense id and reason are required.');
    }
    const data = await cancelExpense(deps.prisma, req.staffAuth!, params.data.id, body.data.reason);
    return reply.code(200).send({ data, meta: { requestId: req.id } });
  });

  // Vendors
  app.get('/api/v1/staff/vendors', { preHandler: guard }, async (req, reply) => {
    const vendors = await listVendors(deps.prisma, req.staffAuth!);
    return reply.code(200).send({ data: { vendors }, meta: { requestId: req.id } });
  });

  app.post('/api/v1/staff/vendors', { preHandler: guard }, async (req, reply) => {
    const body = z
      .object({
        name: z.string().trim().min(2).max(100),
        phone: z.string().trim().max(25).optional(),
        notes: z.string().trim().max(300).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!body.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid vendor payload.');
    const data = await createVendor(deps.prisma, req.staffAuth!, body.data);
    return reply.code(201).send({ data, meta: { requestId: req.id } });
  });

  // Vendor Bills & Part Payments
  app.get('/api/v1/staff/vendor-bills', { preHandler: guard }, async (req, reply) => {
    const query = z
      .object({
        vendorId: uuidSchema.optional(),
        from: dateSchema.optional(),
        to: dateSchema.optional(),
        includeCancelled: z.enum(['true', 'false']).optional(),
      })
      .strict()
      .safeParse(req.query);
    if (!query.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid vendor bills filter.');
    const bills = await listVendorBills(deps.prisma, req.staffAuth!, {
      ...(query.data.vendorId ? { vendorId: query.data.vendorId } : {}),
      ...(query.data.from ? { from: query.data.from } : {}),
      ...(query.data.to ? { to: query.data.to } : {}),
      includeCancelled: query.data.includeCancelled === 'true',
    });
    return reply.code(200).send({ data: { bills }, meta: { requestId: req.id } });
  });

  app.post('/api/v1/staff/vendor-bills', { preHandler: guard }, async (req, reply) => {
    const idempotencyKey = requireIdempotencyKey(req);
    const body = z
      .object({
        vendorId: uuidSchema,
        categoryId: uuidSchema,
        billDate: dateSchema,
        billNumber: z.string().trim().max(50).optional(),
        amountPaise: amountSchema,
        note: z.string().trim().max(300).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!body.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid vendor bill payload.');
    const result = await createVendorBill(deps.prisma, req.staffAuth!, {
      idempotencyKey,
      ...body.data,
    });
    return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
  });

  app.post('/api/v1/staff/vendor-bills/:id/cancel', { preHandler: guard }, async (req, reply) => {
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = cancelSchema.safeParse(req.body);
    if (!params.success || !body.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Valid bill id and reason are required.');
    }
    const data = await cancelVendorBill(deps.prisma, req.staffAuth!, params.data.id, body.data.reason);
    return reply.code(200).send({ data, meta: { requestId: req.id } });
  });

  app.post('/api/v1/staff/vendor-bills/:id/payments', { preHandler: guard }, async (req, reply) => {
    const idempotencyKey = requireIdempotencyKey(req);
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = z
      .object({
        paidDate: dateSchema,
        amountPaise: amountSchema,
        paymentMethod: methodSchema,
        fromCashDrawer: z.boolean().optional(),
        reference: z.string().trim().max(64).optional(),
        note: z.string().trim().max(300).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!params.success || !body.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid vendor payment payload.');
    }
    const result = await recordVendorBillPayment(
      deps.prisma,
      req.staffAuth!,
      params.data.id,
      { idempotencyKey, ...body.data },
    );
    return reply.code(result.statusCode).send({ data: result.data, meta: { requestId: req.id } });
  });

  app.post('/api/v1/staff/vendor-bill-payments/:id/cancel', { preHandler: guard }, async (req, reply) => {
    const params = z.object({ id: uuidSchema }).safeParse(req.params);
    const body = cancelSchema.safeParse(req.body);
    if (!params.success || !body.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Valid payment id and reason are required.');
    }
    const data = await cancelVendorBillPayment(
      deps.prisma,
      req.staffAuth!,
      params.data.id,
      body.data.reason,
    );
    return reply.code(200).send({ data, meta: { requestId: req.id } });
  });
}
