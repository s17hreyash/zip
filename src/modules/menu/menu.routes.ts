import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../../shared/types.js';
import { buildRequireStaffAuth } from '../auth/middleware.js';
import { requirePermission } from '../auth/rbac.js';
import {
  attachModifierGroupToItem,
  createCategory,
  createMenuItem,
  createModifierGroup,
  createModifierOption,
  detachModifierGroupFromItem,
  getLatestMenuSnapshot,
  getPublicCafeMenu,
  getPublicTableMenu,
  listCategories,
  listMenuItems,
  listModifierGroups,
  publishMenuVersion,
  toggleMenuItemAvailability,
  updateCategory,
  updateMenuItem,
  updateModifierGroup,
  updateModifierOption,
} from './menu.service.js';

const categorySchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    sortOrder: z.number().int().min(0).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const createItemSchema = z
  .object({
    categoryId: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(400).nullable().optional(),
    basePricePaise: z.number().int().min(0),
    gstRateBps: z.number().int().min(0).max(2800).nullable().optional(),
    hsnSacCode: z.string().trim().max(16).nullable().optional(),
    prepTimeMin: z.number().int().min(1).max(120).optional(),
    shortCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{1,10}$/, 'shortCode must be 1-10 letters or numbers.')
      .nullable()
      .optional(),
    isFavourite: z.boolean().optional(),
    isVeg: z.boolean().nullable().optional(),
    sortOrder: z.number().int().min(0).optional(),
    modifierGroupIds: z.array(z.string().uuid()).max(20).optional(),
  })
  .strict();

const updateItemSchema = z
  .object({
    categoryId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(400).nullable().optional(),
    basePricePaise: z.number().int().min(0).optional(),
    gstRateBps: z.number().int().min(0).max(2800).nullable().optional(),
    hsnSacCode: z.string().trim().max(16).nullable().optional(),
    prepTimeMin: z.number().int().min(1).max(120).optional(),
    shortCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{1,10}$/, 'shortCode must be 1-10 letters or numbers.')
      .nullable()
      .optional(),
    isFavourite: z.boolean().optional(),
    isVeg: z.boolean().nullable().optional(),
    isArchived: z.boolean().optional(),
    sortOrder: z.number().int().min(0).optional(),
  })
  .strict();

const availabilitySchema = z
  .object({
    isAvailable: z.boolean(),
  })
  .strict();

const modifierGroupSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    minSelect: z.number().int().min(0).max(10).optional(),
    maxSelect: z.number().int().min(1).max(20).optional(),
    options: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(80),
            priceDeltaPaise: z.number().int().min(0),
          })
          .strict(),
      )
      .max(50)
      .optional(),
  })
  .strict()
  .refine(
    (g) => (g.minSelect ?? 0) <= (g.maxSelect ?? 1),
    'minSelect cannot exceed maxSelect.',
  );

const updateModifierGroupSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    minSelect: z.number().int().min(0).max(10).optional(),
    maxSelect: z.number().int().min(1).max(20).optional(),
    isArchived: z.boolean().optional(),
  })
  .strict()
  .refine(
    (g) => g.minSelect === undefined || g.maxSelect === undefined || g.minSelect <= g.maxSelect,
    'minSelect cannot exceed maxSelect.',
  );

const createModifierOptionSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    priceDeltaPaise: z.number().int().min(0),
    isAvailable: z.boolean().optional(),
  })
  .strict();

const updateModifierOptionSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    priceDeltaPaise: z.number().int().min(0).optional(),
    isAvailable: z.boolean().optional(),
    isArchived: z.boolean().optional(),
  })
  .strict();

const attachModifierGroupSchema = z
  .object({
    modifierGroupId: z.string().uuid(),
    sortOrder: z.number().int().min(0).optional(),
  })
  .strict();

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

export async function registerMenuRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: { prisma: PrismaClient; cookieSecure: boolean },
) {
  const requireStaffAuth = buildRequireStaffAuth(deps.prisma, deps.cookieSecure);

  // Public browsing (NO LOGIN REQUIRED) — high per-IP limit for busy shared cafe Wi-Fi
  const publicBrowseRateLimit = {
    rateLimit: {
      max: 600,
      timeWindow: '1 minute',
      keyGenerator: (req: { ip: string }) => `pub_browse:${req.ip}`,
    },
  };

  app.get(
    '/api/v1/public/:cafeSlug/menu',
    { config: publicBrowseRateLimit },
    async (req, reply) => {
      const params = z.object({ cafeSlug: z.string().min(1).max(60) }).safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid cafe slug.');
      }
      const data = await getPublicCafeMenu(deps.prisma, params.data.cafeSlug);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.get(
    '/api/v1/public/:cafeSlug/tables/:qrToken',
    { config: publicBrowseRateLimit },
    async (req, reply) => {
      const params = z
        .object({
          cafeSlug: z.string().min(1).max(60),
          qrToken: z.string().min(10).max(200),
        })
        .safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid table QR request.');
      }
      const data = await getPublicTableMenu(deps.prisma, params.data.cafeSlug, params.data.qrToken);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  // Staff menu snapshot
  app.get(
    '/api/v1/staff/menu/latest-snapshot',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const snapshot = await getLatestMenuSnapshot(deps.prisma, req.staffAuth!.activeCafeId);
      return reply.code(200).send({ data: snapshot, meta: { requestId: req.id } });
    },
  );

  // Categories
  app.get('/api/v1/staff/menu/categories', { preHandler: [requireStaffAuth] }, async (req, reply) => {
    const categories = await listCategories(deps.prisma, req.staffAuth!.activeCafeId);
    return reply.code(200).send({ data: { categories }, meta: { requestId: req.id } });
  });

  app.post(
    '/api/v1/staff/menu/categories',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const parsed = categorySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid category payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof createCategory>[2];
      const category = await createCategory(deps.prisma, req.staffAuth!, clean);
      return reply.code(201).send({ data: category, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/menu/categories/:id',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = categorySchema.partial().safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid category update payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof updateCategory>[3];
      const category = await updateCategory(deps.prisma, req.staffAuth!, params.data.id, clean);
      return reply.code(200).send({ data: category, meta: { requestId: req.id } });
    },
  );

  // Items
  app.get('/api/v1/staff/menu/items', { preHandler: [requireStaffAuth] }, async (req, reply) => {
    const items = await listMenuItems(deps.prisma, req.staffAuth!.activeCafeId);
    return reply.code(200).send({ data: { items }, meta: { requestId: req.id } });
  });

  app.post(
    '/api/v1/staff/menu/items',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const parsed = createItemSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid menu item payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof createMenuItem>[2];
      const item = await createMenuItem(deps.prisma, req.staffAuth!, clean);
      return reply.code(201).send({ data: item, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/menu/items/:id',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = updateItemSchema.safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid menu item update payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof updateMenuItem>[3];
      const item = await updateMenuItem(deps.prisma, req.staffAuth!, params.data.id, clean);
      return reply.code(200).send({ data: item, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/menu/items/:id/availability',
    { preHandler: [requireStaffAuth, requirePermission('menu.availability.toggle')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = availabilitySchema.safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid availability payload.');
      }
      const item = await toggleMenuItemAvailability(
        deps.prisma,
        req.staffAuth!,
        params.data.id,
        parsed.data.isAvailable,
      );
      return reply.code(200).send({ data: item, meta: { requestId: req.id } });
    },
  );

  // Modifier groups
  app.get(
    '/api/v1/staff/menu/modifier-groups',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const groups = await listModifierGroups(deps.prisma, req.staffAuth!.activeCafeId);
      return reply.code(200).send({ data: { modifierGroups: groups }, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/menu/modifier-groups',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const parsed = modifierGroupSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid modifier group payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof createModifierGroup>[2];
      const group = await createModifierGroup(deps.prisma, req.staffAuth!, clean);
      return reply.code(201).send({ data: group, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/menu/modifier-groups/:id',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = updateModifierGroupSchema.safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid modifier group update payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof updateModifierGroup>[3];
      const group = await updateModifierGroup(deps.prisma, req.staffAuth!, params.data.id, clean);
      return reply.code(200).send({ data: group, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/menu/modifier-groups/:id/options',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = createModifierOptionSchema.safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid modifier option payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof createModifierOption>[3];
      const option = await createModifierOption(deps.prisma, req.staffAuth!, params.data.id, clean);
      return reply.code(201).send({ data: option, meta: { requestId: req.id } });
    },
  );

  app.patch(
    '/api/v1/staff/menu/modifier-options/:id',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = updateModifierOptionSchema.safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid modifier option update payload.');
      }
      const clean = stripUndefined(parsed.data) as Parameters<typeof updateModifierOption>[3];
      const option = await updateModifierOption(deps.prisma, req.staffAuth!, params.data.id, clean);
      return reply.code(200).send({ data: option, meta: { requestId: req.id } });
    },
  );

  app.post(
    '/api/v1/staff/menu/items/:id/modifier-groups',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
      const parsed = attachModifierGroupSchema.safeParse(req.body);
      if (!params.success || !parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid modifier group link payload.');
      }
      const link = await attachModifierGroupToItem(
        deps.prisma,
        req.staffAuth!,
        params.data.id,
        parsed.data.modifierGroupId,
        parsed.data.sortOrder,
      );
      return reply.code(201).send({ data: link, meta: { requestId: req.id } });
    },
  );

  app.delete(
    '/api/v1/staff/menu/items/:id/modifier-groups/:groupId',
    { preHandler: [requireStaffAuth, requirePermission('menu.manage')] },
    async (req, reply) => {
      const params = z
        .object({ id: z.string().uuid(), groupId: z.string().uuid() })
        .safeParse(req.params);
      if (!params.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid item or modifier group id.');
      }
      const result = await detachModifierGroupFromItem(
        deps.prisma,
        req.staffAuth!,
        params.data.id,
        params.data.groupId,
      );
      return reply.code(200).send({ data: result, meta: { requestId: req.id } });
    },
  );

  // Publish immutable version snapshot
  app.post(
    '/api/v1/staff/menu/publish',
    { preHandler: [requireStaffAuth, requirePermission('menu.publish')] },
    async (req, reply) => {
      const version = await publishMenuVersion(deps.prisma, req.staffAuth!);
      return reply.code(201).send({ data: version, meta: { requestId: req.id } });
    },
  );
}
