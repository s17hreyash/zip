import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../../shared/types.js';
import { buildRequireStaffAuth } from '../auth/middleware.js';
import { requirePermission } from '../auth/rbac.js';
import {
  createDevice,
  createPrinter,
  createTable,
  getCafeOverview,
  listDevices,
  listPrinters,
  listTables,
  regenerateTableQr,
  replaceOperatingHours,
  revokeDevice,
  setCafeOnlineOverride,
  updateCafeSettings,
  updateCafeUpi,
  updatePrinter,
  updateTable,
  type UpdateCafeSettingsInput,
} from './cafes.service.js';

const updateSettingsSchema = z
  .object({
    payAtPickupEnabled: z.boolean().optional(),
    directDeliveryEnabled: z.boolean().optional(),
    deliveryFeePaise: z.number().int().min(0).optional(),
    taxEnabled: z.boolean().optional(),
    taxPricingMode: z.enum(['INCLUSIVE', 'EXCLUSIVE']).optional(),
    defaultGstBps: z.number().int().min(0).max(2800).optional(),
    // invoiceNumberPattern is intentionally NOT editable (locked to {CAFE2}{DEV2}/{FY4}/{SEQ6}).
    offlineHeartbeatTimeoutSec: z.number().int().min(20).max(600).optional(),
    deviceAckTimeoutSec: z.number().int().min(15).max(300).optional(),
    deliveryAcceptTimeoutSec: z.number().int().min(60).max(3600).optional(),
    prearrivalPrepBufferMin: z.number().int().min(0).max(30).optional(),
    noshowGraceMin: z.number().int().min(5).max(240).optional(),
    tableSessionSettledCloseMin: z.number().int().min(1).max(240).optional(),
    tableSessionIdleCloseMin: z.number().int().min(30).max(720).optional(),
    suspiciousUnpaidOrderLimit: z.number().int().min(1).max(20).optional(),
    suspiciousOrderValuePaise: z.number().int().min(0).optional(),
    regularVisitThreshold30d: z.number().int().min(2).max(50).optional(),
    visitGroupingWindowMin: z.number().int().min(15).max(360).optional(),
    receiptQrValidHours: z.number().int().min(1).max(720).optional(),
    offlinePinWindowHours: z.number().int().min(1).max(168).optional(),
    offlineIdleLockMin: z.number().int().min(1).max(120).optional(),
    counterPhoneWarnPerDay: z.number().int().min(2).max(100).optional(),
    maxStaffDiscountBps: z.number().int().min(0).max(10000).optional(),
    maxManagerDiscountBps: z.number().int().min(0).max(10000).optional(),
    maxManagerDiscountPaise: z.number().int().min(0).optional(),
  })
  .strict();

const upiSchema = z
  .object({
    upiId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9.\-_]{2,64}@[a-zA-Z]{2,32}$/, 'Invalid UPI ID format')
      .nullable(),
    upiPayeeName: z.string().trim().min(1).max(100).nullable(),
  })
  .strict();

const TIME_HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

const hoursSchema = z
  .object({
    hours: z
      .array(
        z
          .object({
            dayOfWeek: z.number().int().min(0).max(6),
            isClosed: z.boolean(),
            openTimeLocal: z.string().regex(TIME_HHMM_REGEX, 'Invalid HH:MM time').nullable(),
            closeTimeLocal: z.string().regex(TIME_HHMM_REGEX, 'Invalid HH:MM time').nullable(),
          })
          .strict()
          .refine(
            (h) => h.isClosed || (h.openTimeLocal !== null && h.closeTimeLocal !== null),
            'Open days must specify openTimeLocal and closeTimeLocal.',
          ),
      )
      .max(7)
      .refine((arr) => {
        const seen = new Set(arr.map((h) => h.dayOfWeek));
        return seen.size === arr.length;
      }, 'Duplicate dayOfWeek entries are not allowed.'),
  })
  .strict();

const onlineOverrideSchema = z
  .object({
    manualOfflineOverride: z.boolean(),
  })
  .strict();

const createTableSchema = z
  .object({
    tableLabel: z.string().trim().min(1).max(30),
    area: z.string().trim().min(1).max(40).optional(),
  })
  .strict();

const updateTableSchema = z
  .object({
    tableLabel: z.string().trim().min(1).max(30).optional(),
    area: z.string().trim().min(1).max(40).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const createDeviceSchema = z
  .object({
    deviceCode: z.string().regex(/^[A-Z0-9]{2}$/, 'deviceCode must be exactly 2 uppercase alphanumeric chars'),
    label: z.string().trim().min(1).max(80),
    deviceType: z.enum(['POS_COUNTER', 'KITCHEN_DISPLAY', 'SHARED_POS_KITCHEN']),
    osPlatform: z.enum(['windows', 'android', 'web', 'ios', 'other']),
  })
  .strict();

const createPrinterSchema = z
  .object({
    deviceId: z.string().uuid(),
    name: z.string().trim().min(1).max(80),
    printerRole: z.enum(['RECEIPT', 'KOT', 'BOTH']),
    transport: z.enum(['LAN_TCP', 'USB', 'BLUETOOTH', 'BROWSER_FALLBACK']),
    connectionTarget: z.string().trim().max(120).nullable().optional(),
    paperWidthMm: z.union([z.literal(58), z.literal(80)]).optional(),
    modelName: z.string().trim().max(100).nullable().optional(),
  })
  .strict();

const updatePrinterSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    printerRole: z.enum(['RECEIPT', 'KOT', 'BOTH']).optional(),
    transport: z.enum(['LAN_TCP', 'USB', 'BLUETOOTH', 'BROWSER_FALLBACK']).optional(),
    connectionTarget: z.string().trim().max(120).nullable().optional(),
    paperWidthMm: z.union([z.literal(58), z.literal(80)]).optional(),
    modelName: z.string().trim().max(100).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

export async function registerCafeRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: { prisma: PrismaClient; cookieSecure: boolean },
) {
  const requireStaffAuth = buildRequireStaffAuth(deps.prisma, deps.cookieSecure);

  app.get('/api/v1/staff/cafe', { preHandler: [requireStaffAuth] }, async (req, reply) => {
    const data = await getCafeOverview(deps.prisma, req.staffAuth!.activeCafeId);
    return reply.code(200).send({ data, meta: { requestId: req.id } });
  });

  app.patch(
    '/api/v1/staff/cafe/settings',
    { preHandler: [requireStaffAuth, requirePermission('cafe.settings.manage')] },
    async (req, reply) => {
      const parsed = updateSettingsSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid cafe settings payload.');
      }
      const clean = stripUndefined(parsed.data) as UpdateCafeSettingsInput;
      const settings = await updateCafeSettings(deps.prisma, req.staffAuth!, clean);
      return reply.code(200).send({ data: settings, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/cafe/upi',
    { preHandler: [requireStaffAuth, requirePermission('cafe.upi.update')] },
    async (req, reply) => {
      const parsed = upiSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid UPI settings payload.');
      }
      const updated = await updateCafeUpi(deps.prisma, req.staffAuth!, parsed.data);
      return reply.code(200).send({ data: updated, meta: { requestId: req.id } });
    },
  );

  app.put(
    '/api/v1/staff/cafe/hours',
    { preHandler: [requireStaffAuth, requirePermission('cafe.hours.manage')] },
    async (req, reply) => {
      const parsed = hoursSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid operating hours payload.');
      }
      const updated = await replaceOperatingHours(deps.prisma, req.staffAuth!, parsed.data.hours);
      return reply.code(200).send({ data: { hours: updated }, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/cafe/online-override',
    { preHandler: [requireStaffAuth, requirePermission('cafe.online_override')] },
    async (req, reply) => {
      const parsed = onlineOverrideSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid online override payload.');
      }
      const updated = await setCafeOnlineOverride(
        deps.prisma,
        req.staffAuth!,
        parsed.data.manualOfflineOverride,
      );
      return reply.code(200).send({ data: updated, meta: { requestId: req.id } });
    },
  );

  // Tables
  app.get('/api/v1/staff/tables', { preHandler: [requireStaffAuth] }, async (req, reply) => {
    const tables = await listTables(deps.prisma, req.staffAuth!.activeCafeId);
    return reply.code(200).send({ data: { tables }, meta: { requestId: req.id } });
  });

  app.post(
    '/api/v1/staff/tables',
    { preHandler: [requireStaffAuth, requirePermission('cafe.tables.manage')] },
    async (req, reply) => {
      const parsed = createTableSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table payload.');
      }
      const table = await createTable(
        deps.prisma,
        req.staffAuth!,
        parsed.data.tableLabel,
        parsed.data.area ?? 'Main',
      );
      return reply.code(201).send({ data: table, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/tables/:id',
    { preHandler: [requireStaffAuth, requirePermission('cafe.tables.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = updateTableSchema.safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table update payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof updateTable>[3];
      const table = await updateTable(deps.prisma, req.staffAuth!, params.data.id, clean);
      return reply.code(200).send({ data: table, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/tables/:id/regenerate-qr',
    { preHandler: [requireStaffAuth, requirePermission('cafe.tables.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table id.');
      }
      const result = await regenerateTableQr(deps.prisma, req.staffAuth!, params.data.id);
      return reply.code(200).send({ data: result, meta: { requestId: req.id } });
    },
  );

  // Devices
  app.get('/api/v1/staff/devices', { preHandler: [requireStaffAuth] }, async (req, reply) => {
    const devices = await listDevices(deps.prisma, req.staffAuth!.activeCafeId);
    return reply.code(200).send({ data: { devices }, meta: { requestId: req.id } });
  });

  app.post(
    '/api/v1/staff/devices',
    { preHandler: [requireStaffAuth, requirePermission('cafe.devices.manage')] },
    async (req, reply) => {
      const parsed = createDeviceSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid device payload.');
      }
      const device = await createDevice(deps.prisma, req.staffAuth!, parsed.data);
      return reply.code(201).send({ data: device, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/devices/:id/revoke',
    { preHandler: [requireStaffAuth, requirePermission('cafe.devices.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid device id.');
      }
      const device = await revokeDevice(deps.prisma, req.staffAuth!, params.data.id);
      return reply.code(200).send({ data: device, meta: { requestId: req.id } });
    },
  );

  // Printers
  app.get('/api/v1/staff/printers', { preHandler: [requireStaffAuth] }, async (req, reply) => {
    const printers = await listPrinters(deps.prisma, req.staffAuth!.activeCafeId);
    return reply.code(200).send({ data: { printers }, meta: { requestId: req.id } });
  });

  app.post(
    '/api/v1/staff/printers',
    { preHandler: [requireStaffAuth, requirePermission('cafe.printers.manage')] },
    async (req, reply) => {
      const parsed = createPrinterSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid printer payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof createPrinter>[2];
      const printer = await createPrinter(deps.prisma, req.staffAuth!, clean);
      return reply.code(201).send({ data: printer, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/printers/:id',
    { preHandler: [requireStaffAuth, requirePermission('cafe.printers.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = updatePrinterSchema.safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid printer update payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof updatePrinter>[3];
      const printer = await updatePrinter(deps.prisma, req.staffAuth!, params.data.id, clean);
      return reply.code(200).send({ data: printer, meta: { requestId: req.id } });
    },
  );
}
