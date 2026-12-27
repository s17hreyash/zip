import type { PrismaClient } from '@prisma/client';
import { hashToken } from '../../shared/crypto.js';
import { AppError, type StaffAuthContext } from '../../shared/types.js';
import { writeAuditLog } from '../audit/audit.service.js';

export async function listCategories(prisma: PrismaClient, cafeId: string) {
  return prisma.menuCategory.findMany({
    where: { cafeId },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
}

export async function createCategory(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: { name: string; sortOrder?: number; isActive?: boolean },
) {
  const dup = await prisma.menuCategory.findFirst({
    where: { cafeId: auth.activeCafeId, name: { equals: input.name, mode: 'insensitive' } },
    select: { id: true },
  });
  if (dup) {
    throw new AppError(409, 'DUPLICATE_CATEGORY_NAME', 'A category with that name already exists.');
  }
  return prisma.menuCategory.create({
    data: {
      cafeId: auth.activeCafeId,
      name: input.name,
      sortOrder: input.sortOrder ?? 0,
      isActive: input.isActive ?? true,
    },
  });
}

export async function updateCategory(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  categoryId: string,
  input: { name?: string; sortOrder?: number; isActive?: boolean },
) {
  const existing = await prisma.menuCategory.findFirst({
    where: { id: categoryId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Category not found.');
  }
  if (input.name !== undefined && input.name.toLowerCase() !== existing.name.toLowerCase()) {
    const dup = await prisma.menuCategory.findFirst({
      where: {
        cafeId: auth.activeCafeId,
        id: { not: existing.id },
        name: { equals: input.name, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (dup) {
      throw new AppError(409, 'DUPLICATE_CATEGORY_NAME', 'A category with that name already exists.');
    }
  }
  return prisma.menuCategory.update({ where: { id: existing.id }, data: input });
}

export async function listMenuItems(prisma: PrismaClient, cafeId: string) {
  return prisma.menuItem.findMany({
    where: { cafeId, isArchived: false },
    include: { modifierGroups: { orderBy: { sortOrder: 'asc' } } },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
}

function normalizeShortCode(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length === 0 ? null : trimmed;
}

function isShortCodeConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const msg = String((err as { message?: unknown }).message ?? '');
  return code === 'P2002' && msg.includes('short_code');
}

export async function createMenuItem(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: {
    categoryId: string;
    name: string;
    description?: string | null;
    basePricePaise: number;
    gstRateBps?: number | null;
    hsnSacCode?: string | null;
    prepTimeMin?: number;
    shortCode?: string | null;
    isFavourite?: boolean;
    isVeg?: boolean | null;
    sortOrder?: number;
    modifierGroupIds?: string[];
  },
) {
  const cat = await prisma.menuCategory.findFirst({
    where: { id: input.categoryId, cafeId: auth.activeCafeId },
  });
  if (!cat) {
    throw new AppError(404, 'NOT_FOUND', 'Category not found.');
  }

  const normalizedShortCode = normalizeShortCode(input.shortCode) ?? null;
  if (normalizedShortCode !== null) {
    const dup = await prisma.menuItem.findFirst({
      where: { cafeId: auth.activeCafeId, shortCode: normalizedShortCode },
      select: { id: true },
    });
    if (dup) {
      throw new AppError(
        409,
        'DUPLICATE_SHORT_CODE',
        `Short code "${normalizedShortCode}" is already used by another item.`,
      );
    }
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const item = await tx.menuItem.create({
        data: {
          cafeId: auth.activeCafeId,
          categoryId: input.categoryId,
          name: input.name,
          description: input.description ?? null,
          basePricePaise: input.basePricePaise,
          gstRateBps: input.gstRateBps ?? null,
          hsnSacCode: input.hsnSacCode ?? null,
          prepTimeMin: input.prepTimeMin ?? 5,
          shortCode: normalizedShortCode,
          isFavourite: input.isFavourite ?? false,
          isVeg: input.isVeg ?? null,
          sortOrder: input.sortOrder ?? 0,
        },
      });

      if (input.modifierGroupIds && input.modifierGroupIds.length > 0) {
        for (let i = 0; i < input.modifierGroupIds.length; i++) {
          const groupId = input.modifierGroupIds[i]!;
          const grp = await tx.modifierGroup.findFirst({
            where: { id: groupId, cafeId: auth.activeCafeId },
          });
          if (!grp) {
            throw new AppError(404, 'NOT_FOUND', 'Modifier group not found.');
          }
          await tx.menuItemModifierGroup.create({
            data: {
              cafeId: auth.activeCafeId,
              menuItemId: item.id,
              modifierGroupId: groupId,
              sortOrder: i,
            },
          });
        }
      }
      return item;
    });
  } catch (err) {
    if (isShortCodeConflict(err)) {
      throw new AppError(
        409,
        'DUPLICATE_SHORT_CODE',
        `Short code "${normalizedShortCode}" is already used by another item.`,
      );
    }
    throw err;
  }
}

export async function updateMenuItem(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  itemId: string,
  input: {
    categoryId?: string;
    name?: string;
    description?: string | null;
    basePricePaise?: number;
    gstRateBps?: number | null;
    hsnSacCode?: string | null;
    prepTimeMin?: number;
    shortCode?: string | null;
    isFavourite?: boolean;
    isVeg?: boolean | null;
    isArchived?: boolean;
    sortOrder?: number;
  },
) {
  const existing = await prisma.menuItem.findFirst({
    where: { id: itemId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Menu item not found.');
  }
  if (input.categoryId) {
    const cat = await prisma.menuCategory.findFirst({
      where: { id: input.categoryId, cafeId: auth.activeCafeId },
    });
    if (!cat) {
      throw new AppError(404, 'NOT_FOUND', 'Category not found.');
    }
  }

  const normalizedShortCode = normalizeShortCode(input.shortCode);
  if (normalizedShortCode !== undefined && normalizedShortCode !== null && normalizedShortCode !== existing.shortCode) {
    const dup = await prisma.menuItem.findFirst({
      where: {
        cafeId: auth.activeCafeId,
        shortCode: normalizedShortCode,
        id: { not: existing.id },
      },
      select: { id: true },
    });
    if (dup) {
      throw new AppError(
        409,
        'DUPLICATE_SHORT_CODE',
        `Short code "${normalizedShortCode}" is already used by another item.`,
      );
    }
  }

  const data = {
    ...input,
    ...(normalizedShortCode !== undefined ? { shortCode: normalizedShortCode } : {}),
  };

  try {
    return await prisma.$transaction(async (tx) => {
      const updated = await tx.menuItem.update({
        where: { id: existing.id },
        data,
      });
      if (input.basePricePaise !== undefined && input.basePricePaise !== existing.basePricePaise) {
        await writeAuditLog(tx, {
          cafeId: auth.activeCafeId,
          actorUserId: auth.userId,
          actorRole: auth.role,
          action: 'menu.item_price_updated',
          entityType: 'menu_item',
          entityId: existing.id,
          metadata: {
            beforePricePaise: existing.basePricePaise,
            afterPricePaise: updated.basePricePaise,
          },
        });
      }
      return updated;
    });
  } catch (err) {
    if (isShortCodeConflict(err)) {
      throw new AppError(
        409,
        'DUPLICATE_SHORT_CODE',
        `Short code "${normalizedShortCode}" is already used by another item.`,
      );
    }
    throw err;
  }
}

export async function toggleMenuItemAvailability(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  itemId: string,
  isAvailable: boolean,
) {
  const existing = await prisma.menuItem.findFirst({
    where: { id: itemId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Menu item not found.');
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.menuItem.update({
      where: { id: existing.id },
      data: { isAvailable },
    });
    await tx.menuAvailabilityLog.create({
      data: {
        cafeId: auth.activeCafeId,
        menuItemId: existing.id,
        isAvailable,
        changedByUserId: auth.userId,
      },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'menu.availability_toggled',
      entityType: 'menu_item',
      entityId: existing.id,
      metadata: { isAvailable },
    });
    return updated;
  });
}

export async function listModifierGroups(prisma: PrismaClient, cafeId: string) {
  return prisma.modifierGroup.findMany({
    where: { cafeId, isArchived: false },
    include: { options: { where: { isArchived: false } } },
    orderBy: { name: 'asc' },
  });
}

export async function createModifierGroup(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: {
    name: string;
    minSelect?: number;
    maxSelect?: number;
    options?: Array<{ name: string; priceDeltaPaise: number }>;
  },
) {
  const minSelect = input.minSelect ?? 0;
  const maxSelect = input.maxSelect ?? 1;
  if (minSelect > maxSelect) {
    throw new AppError(400, 'VALIDATION_ERROR', 'minSelect cannot exceed maxSelect.');
  }

  const dup = await prisma.modifierGroup.findFirst({
    where: { cafeId: auth.activeCafeId, isArchived: false, name: { equals: input.name, mode: 'insensitive' } },
    select: { id: true },
  });
  if (dup) {
    throw new AppError(409, 'DUPLICATE_MODIFIER_GROUP', 'A modifier group with that name already exists.');
  }

  return prisma.$transaction(async (tx) => {
    const group = await tx.modifierGroup.create({
      data: {
        cafeId: auth.activeCafeId,
        name: input.name,
        minSelect,
        maxSelect,
      },
    });
    if (input.options && input.options.length > 0) {
      for (const opt of input.options) {
        await tx.modifierOption.create({
          data: {
            cafeId: auth.activeCafeId,
            groupId: group.id,
            name: opt.name,
            priceDeltaPaise: opt.priceDeltaPaise,
          },
        });
      }
    }
    return tx.modifierGroup.findUnique({
      where: { id: group.id },
      include: { options: true },
    });
  });
}

export async function updateModifierGroup(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  groupId: string,
  input: { name?: string; minSelect?: number; maxSelect?: number; isArchived?: boolean },
) {
  const existing = await prisma.modifierGroup.findFirst({
    where: { id: groupId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Modifier group not found.');
  }

  const nextMin = input.minSelect ?? existing.minSelect;
  const nextMax = input.maxSelect ?? existing.maxSelect;
  if (nextMin > nextMax) {
    throw new AppError(400, 'VALIDATION_ERROR', 'minSelect cannot exceed maxSelect.');
  }

  if (input.name !== undefined && input.name.toLowerCase() !== existing.name.toLowerCase()) {
    const dup = await prisma.modifierGroup.findFirst({
      where: {
        cafeId: auth.activeCafeId,
        id: { not: existing.id },
        isArchived: false,
        name: { equals: input.name, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (dup) {
      throw new AppError(409, 'DUPLICATE_MODIFIER_GROUP', 'A modifier group with that name already exists.');
    }
  }

  return prisma.modifierGroup.update({
    where: { id: existing.id },
    data: input,
    include: { options: { where: { isArchived: false } } },
  });
}

export async function createModifierOption(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  groupId: string,
  input: { name: string; priceDeltaPaise: number; isAvailable?: boolean },
) {
  const group = await prisma.modifierGroup.findFirst({
    where: { id: groupId, cafeId: auth.activeCafeId },
  });
  if (!group) {
    throw new AppError(404, 'NOT_FOUND', 'Modifier group not found.');
  }

  const dup = await prisma.modifierOption.findFirst({
    where: {
      cafeId: auth.activeCafeId,
      groupId: group.id,
      isArchived: false,
      name: { equals: input.name, mode: 'insensitive' },
    },
    select: { id: true },
  });
  if (dup) {
    throw new AppError(409, 'DUPLICATE_MODIFIER_OPTION', 'An option with that name already exists in this group.');
  }

  return prisma.modifierOption.create({
    data: {
      cafeId: auth.activeCafeId,
      groupId: group.id,
      name: input.name,
      priceDeltaPaise: input.priceDeltaPaise,
      isAvailable: input.isAvailable ?? true,
    },
  });
}

export async function updateModifierOption(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  optionId: string,
  input: { name?: string; priceDeltaPaise?: number; isAvailable?: boolean; isArchived?: boolean },
) {
  const existing = await prisma.modifierOption.findFirst({
    where: { id: optionId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Modifier option not found.');
  }

  if (input.name !== undefined && input.name.toLowerCase() !== existing.name.toLowerCase()) {
    const dup = await prisma.modifierOption.findFirst({
      where: {
        cafeId: auth.activeCafeId,
        groupId: existing.groupId,
        id: { not: existing.id },
        isArchived: false,
        name: { equals: input.name, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (dup) {
      throw new AppError(409, 'DUPLICATE_MODIFIER_OPTION', 'An option with that name already exists in this group.');
    }
  }

  return prisma.modifierOption.update({
    where: { id: existing.id },
    data: input,
  });
}

export async function attachModifierGroupToItem(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  itemId: string,
  modifierGroupId: string,
  sortOrder = 0,
) {
  const [item, group] = await Promise.all([
    prisma.menuItem.findFirst({ where: { id: itemId, cafeId: auth.activeCafeId } }),
    prisma.modifierGroup.findFirst({ where: { id: modifierGroupId, cafeId: auth.activeCafeId } }),
  ]);
  if (!item || !group) {
    throw new AppError(404, 'NOT_FOUND', 'Menu item or modifier group not found.');
  }

  return prisma.menuItemModifierGroup.upsert({
    where: {
      cafeId_menuItemId_modifierGroupId: {
        cafeId: auth.activeCafeId,
        menuItemId: item.id,
        modifierGroupId: group.id,
      },
    },
    update: { sortOrder },
    create: {
      cafeId: auth.activeCafeId,
      menuItemId: item.id,
      modifierGroupId: group.id,
      sortOrder,
    },
  });
}

export async function detachModifierGroupFromItem(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  itemId: string,
  modifierGroupId: string,
) {
  const item = await prisma.menuItem.findFirst({ where: { id: itemId, cafeId: auth.activeCafeId } });
  if (!item) {
    throw new AppError(404, 'NOT_FOUND', 'Menu item not found.');
  }
  const deleted = await prisma.menuItemModifierGroup.deleteMany({
    where: {
      cafeId: auth.activeCafeId,
      menuItemId: item.id,
      modifierGroupId,
    },
  });
  if (deleted.count === 0) {
    throw new AppError(404, 'NOT_FOUND', 'Modifier group link not found on this item.');
  }
  return { detached: true };
}

export async function publishMenuVersion(prisma: PrismaClient, auth: StaffAuthContext) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM cafes WHERE id = ${auth.activeCafeId}::uuid FOR UPDATE`;

    const [categories, items, modifierGroups, latest] = await Promise.all([
      tx.menuCategory.findMany({
        where: { cafeId: auth.activeCafeId, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      tx.menuItem.findMany({
        where: { cafeId: auth.activeCafeId, isArchived: false },
        include: { modifierGroups: { orderBy: { sortOrder: 'asc' } } },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      tx.modifierGroup.findMany({
        where: { cafeId: auth.activeCafeId, isArchived: false },
        include: { options: { where: { isArchived: false } } },
        orderBy: { name: 'asc' },
      }),
      tx.menuVersion.findFirst({
        where: { cafeId: auth.activeCafeId },
        orderBy: { versionNumber: 'desc' },
        select: { versionNumber: true },
      }),
    ]);

    const nextVersionNumber = (latest?.versionNumber ?? 0) + 1;
    const snapshot = {
      categories: categories.map((c) => ({ id: c.id, name: c.name, sortOrder: c.sortOrder })),
      items: items.map((i) => ({
        id: i.id,
        categoryId: i.categoryId,
        name: i.name,
        description: i.description,
        basePricePaise: i.basePricePaise,
        gstRateBps: i.gstRateBps,
        hsnSacCode: i.hsnSacCode,
        prepTimeMin: i.prepTimeMin,
        shortCode: i.shortCode,
        isFavourite: i.isFavourite,
        isAvailable: i.isAvailable,
        isVeg: i.isVeg,
        modifierGroupIds: i.modifierGroups.map((mg) => mg.modifierGroupId),
      })),
      modifierGroups: modifierGroups.map((g) => ({
        id: g.id,
        name: g.name,
        minSelect: g.minSelect,
        maxSelect: g.maxSelect,
        options: g.options.map((o) => ({
          id: o.id,
          name: o.name,
          priceDeltaPaise: o.priceDeltaPaise,
          isAvailable: o.isAvailable,
        })),
      })),
    };

    await tx.menuVersion.updateMany({
      where: { cafeId: auth.activeCafeId, isPublished: true },
      data: { isPublished: false },
    });

    const created = await tx.menuVersion.create({
      data: {
        cafeId: auth.activeCafeId,
        versionNumber: nextVersionNumber,
        isPublished: true,
        snapshotJson: snapshot,
        publishedByUserId: auth.userId,
        publishedAt: new Date(),
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'menu.version_published',
      entityType: 'menu_version',
      entityId: created.id,
      metadata: { versionNumber: created.versionNumber },
    });

    return created;
  });
}

export async function getLatestMenuSnapshot(prisma: PrismaClient, cafeId: string) {
  const latest = await prisma.menuVersion.findFirst({
    where: { cafeId, isPublished: true },
    orderBy: { versionNumber: 'desc' },
  });
  if (!latest) {
    throw new AppError(404, 'NOT_FOUND', 'No published menu found.');
  }
  return latest;
}

/** Public zero-login menu endpoint: exposes NO PII, NO internal secrets. */
export async function getPublicCafeMenu(prisma: PrismaClient, cafeSlug: string) {
  const cafe = await prisma.cafe.findUnique({
    where: { slug: cafeSlug },
    select: {
      id: true,
      slug: true,
      name: true,
      timezone: true,
      onlineStatus: true,
      manualOfflineOverride: true,
      settings: {
        select: {
          payAtPickupEnabled: true,
          directDeliveryEnabled: true,
          deliveryFeePaise: true,
          taxEnabled: true,
          taxPricingMode: true,
          defaultGstBps: true,
          upiId: true,
        },
      },
    },
  });
  if (!cafe) {
    throw new AppError(404, 'NOT_FOUND', 'Cafe not found.');
  }

  const latest = await prisma.menuVersion.findFirst({
    where: { cafeId: cafe.id, isPublished: true },
    orderBy: { versionNumber: 'desc' },
    select: {
      id: true,
      versionNumber: true,
      snapshotJson: true,
      publishedAt: true,
    },
  });

  // Live availability overrides snapshot availability so 86'd items vanish instantly without republish.
  const liveAvail = await prisma.menuItem.findMany({
    where: { cafeId: cafe.id, isArchived: false },
    select: { id: true, isAvailable: true },
  });
  const availMap = new Map(liveAvail.map((i) => [i.id, i.isAvailable]));

  return {
    cafe: {
      slug: cafe.slug,
      name: cafe.name,
      timezone: cafe.timezone,
      onlineStatus: cafe.manualOfflineOverride ? 'OFFLINE' : cafe.onlineStatus,
      payAtPickupEnabled: cafe.settings?.payAtPickupEnabled ?? true,
      directDeliveryEnabled: cafe.settings?.directDeliveryEnabled ?? false,
      deliveryFeePaise: cafe.settings?.deliveryFeePaise ?? 0,
      taxEnabled: cafe.settings?.taxEnabled ?? false,
      taxPricingMode: cafe.settings?.taxPricingMode ?? 'INCLUSIVE',
      defaultGstBps: cafe.settings?.defaultGstBps ?? 0,
      upiConfigured: Boolean(cafe.settings?.upiId),
    },
    menuVersionId: latest?.id ?? null,
    versionNumber: latest?.versionNumber ?? 0,
    publishedAt: latest?.publishedAt?.toISOString() ?? null,
    menu: latest?.snapshotJson ?? { categories: [], items: [], modifierGroups: [] },
    liveAvailability: Object.fromEntries(availMap),
  };
}

export async function getPublicTableMenu(
  prisma: PrismaClient,
  cafeSlug: string,
  rawQrToken: string,
) {
  const cafe = await prisma.cafe.findUnique({ where: { slug: cafeSlug }, select: { id: true } });
  if (!cafe) {
    throw new AppError(404, 'NOT_FOUND', 'Table not found.');
  }
  const table = await prisma.cafeTable.findFirst({
    where: {
      cafeId: cafe.id,
      qrTokenHash: hashToken(rawQrToken),
      isActive: true,
    },
    select: { tableLabel: true },
  });
  if (!table) {
    throw new AppError(404, 'NOT_FOUND', 'Table not found.');
  }
  const menu = await getPublicCafeMenu(prisma, cafeSlug);
  return { tableLabel: table.tableLabel, ...menu };
}
