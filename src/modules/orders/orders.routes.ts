import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../../shared/types.js';
import { buildRequireStaffAuth } from '../auth/middleware.js';
import { hasEffectivePermission, requirePermission } from '../auth/rbac.js';
import { getCustomerCookieName } from '../customers/customers.routes.js';
import { authenticateCustomerToken } from '../customers/customers.service.js';
import {
  acceptOrder,
  ackOrder,
  adjustOrderItem,
  cancelOrderByCustomer,
  cancelOrderByStaff,
  closeTableSessionById,
  closeTableSessionManually,
  createCounterOrder,
  createStaffTableOrder,
  getOrderByTrackingToken,
  getStaffOrderById,
  listCustomerOrders,
  listStaffOrders,
  markCustomerArrived,
  placePublicOrder,
  recordApproachingPing,
  rejectOrder,
  transitionOrderByStaff,
} from './orders.service.js';

// Strict schema: rejects any client-supplied price, tax, discount, cafeId, or paymentStatus (BR-09)!
const orderItemInputSchema = z
  .object({
    menuItemId: z.string().uuid(),
    quantity: z.number().int().min(1).max(50),
    modifierOptionIds: z.array(z.string().uuid()).max(20).default([]),
    itemNote: z.string().trim().max(200).optional(),
  })
  .strict();

const placePublicOrderSchema = z
  .object({
    channel: z.enum(['TAKEAWAY', 'TABLE_QR', 'PRE_ARRIVAL', 'DELIVERY']),
    items: z.array(orderItemInputSchema).min(1).max(50),
    menuVersionId: z.string().uuid().optional(),
    tableQrToken: z.string().min(10).max(200).optional(),
    arrivalWindowStart: z.string().datetime().optional(),
    deliveryAddress: z.string().trim().min(5).max(500).optional(),
    deliveryLandmark: z.string().trim().max(200).optional(),
    customerNote: z.string().trim().max(300).optional(),
  })
  .strict();

const createCounterOrderSchema = z
  .object({
    items: z.array(orderItemInputSchema).min(1).max(50),
    deviceId: z.string().uuid().optional(),
    customerPhone: z.string().trim().min(10).max(20).optional(),
    customerName: z.string().trim().min(1).max(80).optional(),
    customerNote: z.string().trim().max(300).optional(),
  })
  .strict();

const cancelCustomerSchema = z
  .object({
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .optional();

const ackOrderSchema = z
  .object({
    deviceId: z.string().uuid().optional(),
  })
  .strict()
  .optional();

const rejectOrderSchema = z
  .object({
    reason: z.enum([
      'STAFF_REJECTED',
      'OUT_OF_STOCK',
      'DELIVERY_UNAVAILABLE',
      'UNPAID_TIMEOUT',
      'OTHER',
    ]),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

const cancelStaffSchema = z
  .object({
    reason: z.enum([
      'STAFF_REJECTED',
      'OUT_OF_STOCK',
      'DELIVERY_UNAVAILABLE',
      'SPOILAGE',
      'OTHER',
    ]),
    note: z.string().trim().min(2).max(300),
  })
  .strict();

const uuidSchema = z.string().uuid();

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

export async function registerOrderRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: { prisma: PrismaClient; cookieSecure: boolean; trackingTokenSecret: string },
) {
  const requireStaffAuth = buildRequireStaffAuth(deps.prisma, deps.cookieSecure);
  const customerCookieName = getCustomerCookieName(deps.cookieSecure);

  async function requireCustomerAuth(req: FastifyRequest, _reply: FastifyReply) {
    const rawCookie = req.cookies[customerCookieName];
    if (!rawCookie) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Customer verification required.');
    }
    const auth = await authenticateCustomerToken(deps.prisma, rawCookie);
    if (!auth) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Customer session is invalid or expired.');
    }
    req.customerAuth = auth;
  }

  function canReadPhone(req: FastifyRequest): boolean {
    return Boolean(req.staffAuth && hasEffectivePermission(req.staffAuth, 'customers.phone.read'));
  }

  app.post(
    '/api/v1/public/:cafeSlug/orders',
    { preHandler: [requireCustomerAuth] },
    async (req, reply) => {
      const idempotencyKey = requireIdempotencyKey(req);
      const params = z.object({ cafeSlug: z.string().min(1).max(60) }).safeParse(req.params);
      const body = placePublicOrderSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order payload.');
      }

      const result = await placePublicOrder(deps.prisma, req.customerAuth!, {
        cafeSlug: params.data.cafeSlug,
        idempotencyKey,
        trackingTokenSecret: deps.trackingTokenSecret,
        channel: body.data.channel,
        items: body.data.items,
        menuVersionId: body.data.menuVersionId,
        tableQrToken: body.data.tableQrToken,
        arrivalWindowStart: body.data.arrivalWindowStart,
        deliveryAddress: body.data.deliveryAddress,
        deliveryLandmark: body.data.deliveryLandmark,
        customerNote: body.data.customerNote,
      });

      return reply.code(result.statusCode).send({
        data: result.data,
        meta: { requestId: req.id },
      });
    },
  );

  app.get(
    '/api/v1/customer/orders',
    { preHandler: [requireCustomerAuth] },
    async (req, reply) => {
      const orders = await listCustomerOrders(deps.prisma, req.customerAuth!);
      return reply.code(200).send({
        data: { orders },
        meta: { requestId: req.id },
      });
    },
  );

  app.get('/api/v1/public/orders/:trackingToken', async (req, reply) => {
    const params = z.object({ trackingToken: z.string().min(10).max(200) }).safeParse(req.params);
    if (!params.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid tracking token.');
    }
    const rawCookie = req.cookies[customerCookieName];
    const customerAuth = rawCookie
      ? (await authenticateCustomerToken(deps.prisma, rawCookie)) ?? undefined
      : undefined;
    const order = await getOrderByTrackingToken(
      deps.prisma,
      params.data.trackingToken,
      customerAuth,
    );
    return reply.code(200).send({
      data: order,
      meta: { requestId: req.id },
    });
  });

  app.post(
    '/api/v1/public/orders/:trackingToken/cancel',
    { preHandler: [requireCustomerAuth] },
    async (req, reply) => {
      const params = z.object({ trackingToken: z.string().min(10).max(200) }).safeParse(req.params);
      const body = cancelCustomerSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid cancel payload.');
      }
      const order = await cancelOrderByCustomer(
        deps.prisma,
        req.customerAuth!,
        params.data.trackingToken,
        body.data?.note,
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  // Pre-arrival "I've arrived" button (promotes NOT_YET -> PREPARING immediately)
  app.post(
    '/api/v1/public/orders/:trackingToken/arrived',
    { preHandler: [requireCustomerAuth] },
    async (req, reply) => {
      const params = z.object({ trackingToken: z.string().min(10).max(200) }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid tracking token.');
      }
      const order = await markCustomerArrived(
        deps.prisma,
        req.customerAuth!,
        params.data.trackingToken,
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  // Stage 1 display-only foreground "Approaching" ping (NEVER alters scheduledPrepAt!)
  app.post(
    '/api/v1/public/orders/:trackingToken/approaching',
    { preHandler: [requireCustomerAuth] },
    async (req, reply) => {
      const params = z.object({ trackingToken: z.string().min(10).max(200) }).safeParse(req.params);
      const body = z
        .object({
          approxDistanceMeters: z.number().int().min(0).max(50_000).optional(),
        })
        .strict()
        .optional()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid approaching payload.');
      }
      const result = await recordApproachingPing(
        deps.prisma,
        req.customerAuth!,
        params.data.trackingToken,
        body.data?.approxDistanceMeters,
      );
      return reply.code(200).send({
        data: result,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/orders',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const idempotencyKey = requireIdempotencyKey(req);
      const body = createCounterOrderSchema.safeParse(req.body);
      if (!body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid counter order payload.');
      }
      const result = await createCounterOrder(deps.prisma, req.staffAuth!, canReadPhone(req), {
        idempotencyKey,
        items: body.data.items,
        deviceId: body.data.deviceId,
        customerPhone: body.data.customerPhone,
        customerName: body.data.customerName,
        customerNote: body.data.customerNote,
      });
      return reply.code(result.statusCode).send({
        data: result.data,
        meta: { requestId: req.id },
      });
    },
  );

  app.get('/api/v1/staff/orders', { preHandler: [requireStaffAuth] }, async (req, reply) => {
    const query = z
      .object({
        status: z
          .enum([
            'PENDING_ACK',
            'EXPIRED',
            'PENDING_ACCEPTANCE',
            'NOT_YET',
            'PREPARING',
            'READY',
            'OUT_FOR_DELIVERY',
            'COMPLETED',
            'CANCELLED',
            'REJECTED',
          ])
          .optional(),
      })
      .safeParse(req.query);
    if (!query.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order filter.');
    }
    const orders = await listStaffOrders(
      deps.prisma,
      req.staffAuth!,
      canReadPhone(req),
      query.data.status,
    );
    return reply.code(200).send({
      data: { orders },
      meta: { requestId: req.id },
    });
  });

  app.get('/api/v1/staff/orders/:id', { preHandler: [requireStaffAuth] }, async (req, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
    if (!params.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order id.');
    }
    const order = await getStaffOrderById(
      deps.prisma,
      req.staffAuth!,
      canReadPhone(req),
      params.data.id,
    );
    return reply.code(200).send({
      data: order,
      meta: { requestId: req.id },
    });
  });

  app.post(
    '/api/v1/staff/orders/:id/ack',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const body = ackOrderSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid ACK payload.');
      }
      const order = await ackOrder(
        deps.prisma,
        req.staffAuth!,
        canReadPhone(req),
        params.data.id,
        body.data?.deviceId,
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/accept',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order id.');
      }
      const order = await acceptOrder(
        deps.prisma,
        req.staffAuth!,
        canReadPhone(req),
        params.data.id,
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/reject',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const body = rejectOrderSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid reject payload.');
      }
      const order = await rejectOrder(
        deps.prisma,
        req.staffAuth!,
        canReadPhone(req),
        params.data.id,
        body.data.reason,
        body.data.note,
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/ready',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order id.');
      }
      const order = await transitionOrderByStaff(
        deps.prisma,
        req.staffAuth!,
        canReadPhone(req),
        params.data.id,
        'READY',
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/out-for-delivery',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order id.');
      }
      const order = await transitionOrderByStaff(
        deps.prisma,
        req.staffAuth!,
        canReadPhone(req),
        params.data.id,
        'OUT_FOR_DELIVERY',
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/complete',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order id.');
      }
      const order = await transitionOrderByStaff(
        deps.prisma,
        req.staffAuth!,
        canReadPhone(req),
        params.data.id,
        'COMPLETED',
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/orders/:id/cancel',
    { preHandler: [requireStaffAuth, requirePermission('order.cancel_ready')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const body = cancelStaffSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid cancel payload.');
      }
      const order = await cancelOrderByStaff(
        deps.prisma,
        req.staffAuth!,
        canReadPhone(req),
        params.data.id,
        body.data.reason,
        body.data.note,
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/tables/:tableId/orders',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const idempotencyKey = requireIdempotencyKey(req);
      const params = z.object({ tableId: z.string().uuid() }).safeParse(req.params);
      const body = z
        .object({
          items: z.array(orderItemInputSchema).min(1).max(50),
          deviceId: z.string().uuid().optional(),
          customerNote: z.string().trim().max(300).optional(),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table order payload.');
      }
      const result = await createStaffTableOrder(deps.prisma, req.staffAuth!, canReadPhone(req), {
        tableId: params.data.tableId,
        idempotencyKey,
        items: body.data.items,
        deviceId: body.data.deviceId,
        customerNote: body.data.customerNote,
      });
      return reply.code(result.statusCode).send({
        data: result.data,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/orders/:orderId/items/:orderItemId/adjust',
    { preHandler: [requireStaffAuth, requirePermission('order.item_void')] },
    async (req, reply) => {
      const params = z
        .object({
          orderId: z.string().uuid(),
          orderItemId: z.string().uuid(),
        })
        .safeParse(req.params);
      const body = z
        .object({
          reduceByQuantity: z.number().int().min(1).max(50),
          reason: z.string().trim().min(2).max(300),
        })
        .strict()
        .safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid item adjustment payload.');
      }
      const order = await adjustOrderItem(
        deps.prisma,
        req.staffAuth!,
        canReadPhone(req),
        params.data.orderId,
        params.data.orderItemId,
        body.data,
      );
      return reply.code(200).send({
        data: order,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/table-sessions/:sessionId/close',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ sessionId: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table session id.');
      }
      const session = await closeTableSessionById(
        deps.prisma,
        req.staffAuth!,
        params.data.sessionId,
      );
      return reply.code(200).send({
        data: session,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/staff/tables/:tableId/close-session',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ tableId: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table id.');
      }
      const session = await closeTableSessionManually(
        deps.prisma,
        req.staffAuth!,
        params.data.tableId,
      );
      return reply.code(200).send({
        data: session,
        meta: { requestId: req.id },
      });
    },
  );
}
