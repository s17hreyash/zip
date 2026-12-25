import type {
  CancelRejectReason,
  OrderChannel,
  OrderStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { generateOpaqueToken, hashToken } from '../../shared/crypto.js';
import { normalizePhone } from '../../shared/phone.js';
import { AppError, type CustomerAuthContext, type StaffAuthContext } from '../../shared/types.js';
import { writeAuditLog } from '../audit/audit.service.js';
import {
  assertTransitionAllowed,
  isCustomerCancellable,
  resolveAcceptedStatus,
  resolvePostAckStatus,
} from './order-state-machine.js';
import {
  computeOrderPricing,
  type OrderItemRequestInput,
  type PricableMenuItem,
} from './pricing.js';

type TxClient = Prisma.TransactionClient;

function isUniqueConstraintError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002');
}

function getLocalBusinessDate(timezone: string, now: Date): Date {
  // Returns YYYY-MM-DD in the cafe's local timezone as a UTC midnight Date for PostgreSQL @db.Date.
  const dateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return new Date(`${dateStr}T00:00:00.000Z`);
}

async function ensureCafeSettings(tx: TxClient, cafeId: string) {
  return tx.cafeSettings.upsert({
    where: { cafeId },
    update: {},
    create: { cafeId },
  });
}

async function ensureVirtualOnlineDevice(tx: TxClient, cafeId: string) {
  const existing = await tx.device.findFirst({
    where: { cafeId, isVirtualOnline: true },
    select: { id: true, deviceCode: true },
  });
  if (existing) return existing;

  // Serialize virtual device creation per cafe.
  await tx.$queryRaw`SELECT id FROM cafes WHERE id = ${cafeId}::uuid FOR UPDATE`;
  const retry = await tx.device.findFirst({
    where: { cafeId, isVirtualOnline: true },
    select: { id: true, deviceCode: true },
  });
  if (retry) return retry;

  // Pick WB if free; otherwise pick a safe 2-char code.
  const wbTaken = await tx.device.findUnique({
    where: { cafeId_deviceCode: { cafeId, deviceCode: 'WB' } },
    select: { id: true },
  });
  const code = wbTaken ? 'ON' : 'WB';
  return tx.device.create({
    data: {
      cafeId,
      deviceCode: code,
      label: 'Online Web Orders',
      deviceType: 'SHARED_POS_KITCHEN',
      osPlatform: 'web',
      isVirtualOnline: true,
    },
    select: { id: true, deviceCode: true },
  });
}

async function generateNextOrderNumber(
  tx: TxClient,
  cafeId: string,
  businessDate: Date,
  deviceCode: string,
): Promise<string> {
  const dateKey = businessDate.toISOString().slice(0, 10);
  const lockHex = hashToken(`order_seq:${cafeId}:${dateKey}:${deviceCode}`).slice(0, 15);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BigInt('0x' + lockHex)})`;

  const prefix = `${deviceCode}-`;
  const count = await tx.order.count({
    where: {
      cafeId,
      businessDate,
      orderNumber: { startsWith: prefix },
    },
  });
  return `${prefix}${String(count + 1).padStart(3, '0')}`;
}

async function loadPricableMenuMap(
  tx: TxClient,
  cafeId: string,
  menuItemIds: string[],
): Promise<Map<string, PricableMenuItem>> {
  const uniqueIds = [...new Set(menuItemIds)];
  const rows = await tx.menuItem.findMany({
    where: { cafeId, id: { in: uniqueIds } },
    include: {
      modifierGroups: {
        include: {
          modifierGroup: {
            include: {
              options: true,
            },
          },
        },
        orderBy: { sortOrder: 'asc' },
      },
    },
  });

  const map = new Map<string, PricableMenuItem>();
  for (const row of rows) {
    const attachedGroups = row.modifierGroups.map((mg) => ({
      id: mg.modifierGroup.id,
      name: mg.modifierGroup.name,
      minSelect: mg.modifierGroup.minSelect,
      maxSelect: mg.modifierGroup.maxSelect,
      isArchived: mg.modifierGroup.isArchived,
    }));
    const availableOptions = row.modifierGroups.flatMap((mg) =>
      mg.modifierGroup.options.map((opt) => ({
        id: opt.id,
        groupId: mg.modifierGroup.id,
        groupName: mg.modifierGroup.name,
        name: opt.name,
        priceDeltaPaise: opt.priceDeltaPaise,
        isAvailable: opt.isAvailable,
        isArchived: opt.isArchived || mg.modifierGroup.isArchived,
      })),
    );
    map.set(row.id, {
      id: row.id,
      name: row.name,
      basePricePaise: row.basePricePaise,
      gstRateBps: row.gstRateBps,
      hsnSacCode: row.hsnSacCode,
      prepTimeMin: row.prepTimeMin,
      isAvailable: row.isAvailable,
      isArchived: row.isArchived,
      attachedGroups,
      availableOptions,
    });
  }
  return map;
}

async function insertOrderItems(
  tx: TxClient,
  cafeId: string,
  orderId: string,
  items: ReturnType<typeof computeOrderPricing>['items'],
) {
  for (const it of items) {
    const createdItem = await tx.orderItem.create({
      data: {
        cafeId,
        orderId,
        menuItemId: it.menuItemId,
        itemNameSnapshot: it.itemNameSnapshot,
        unitPricePaiseSnapshot: it.unitPricePaiseSnapshot,
        quantity: it.quantity,
        modifiersTotalPaise: it.modifiersTotalPaise,
        taxRateBpsSnapshot: it.taxRateBpsSnapshot,
        cgstPaiseSnapshot: it.cgstPaiseSnapshot,
        sgstPaiseSnapshot: it.sgstPaiseSnapshot,
        hsnSacSnapshot: it.hsnSacSnapshot,
        lineTotalPaise: it.lineTotalPaise,
        prepTimeMinSnapshot: it.prepTimeMinSnapshot,
        itemNote: it.itemNote,
      },
      select: { id: true },
    });
    if (it.modifiers.length > 0) {
      await tx.orderItemModifier.createMany({
        data: it.modifiers.map((m) => ({
          cafeId,
          orderItemId: createdItem.id,
          modifierOptionId: m.modifierOptionId,
          groupNameSnapshot: m.groupNameSnapshot,
          optionNameSnapshot: m.optionNameSnapshot,
          priceDeltaPaiseSnapshot: m.priceDeltaPaiseSnapshot,
        })),
      });
    }
  }
}

async function getOrOpenTableSession(tx: TxClient, cafeId: string, tableId: string, now: Date) {
  const existing = await tx.tableSession.findFirst({
    where: { cafeId, tableId, closedAt: null },
  });
  if (existing) {
    return tx.tableSession.update({
      where: { id: existing.id },
      data: { lastActivityAt: now },
    });
  }
  try {
    return await tx.tableSession.create({
      data: {
        cafeId,
        tableId,
        openedAt: now,
        lastActivityAt: now,
      },
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const retry = await tx.tableSession.findFirst({
        where: { cafeId, tableId, closedAt: null },
      });
      if (retry) {
        return tx.tableSession.update({
          where: { id: retry.id },
          data: { lastActivityAt: now },
        });
      }
    }
    throw err;
  }
}

function serializePublicOrder(
  order: {
    id: string;
    orderNumber: string;
    channel: OrderChannel;
    orderStatus: OrderStatus;
    paymentStatus: string;
    subtotalPaise: number;
    taxTotalPaise: number;
    deliveryFeePaise: number;
    totalPaise: number;
    taxPricingModeSnapshot: string;
    isSuspiciousFlagged: boolean;
    isFirstTimeOrder: boolean;
    confirmedAt: Date | null;
    ackDeadlineAt: Date | null;
    promisedReadyAt: Date | null;
    preparingStartedAt: Date | null;
    readyAt: Date | null;
    completedAt: Date | null;
    cancelRejectReason: string | null;
    createdAt: Date;
    items?: Array<{
      id: string;
      itemNameSnapshot: string;
      unitPricePaiseSnapshot: number;
      quantity: number;
      modifiersTotalPaise: number;
      taxRateBpsSnapshot: number;
      cgstPaiseSnapshot: number;
      sgstPaiseSnapshot: number;
      lineTotalPaise: number;
      itemNote: string | null;
      modifiers?: Array<{
        groupNameSnapshot: string;
        optionNameSnapshot: string;
        priceDeltaPaiseSnapshot: number;
      }>;
    }>;
    preArrivalDetail?: {
      arrivalWindowStart: Date;
      arrivalWindowEnd: Date;
      scheduledPrepAt: Date;
    } | null;
  },
  extra?: { trackingToken?: string; replayed?: boolean },
) {
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    channel: order.channel,
    orderStatus: order.orderStatus,
    paymentStatus: order.paymentStatus,
    subtotalPaise: order.subtotalPaise,
    taxTotalPaise: order.taxTotalPaise,
    deliveryFeePaise: order.deliveryFeePaise,
    totalPaise: order.totalPaise,
    taxPricingMode: order.taxPricingModeSnapshot,
    isSuspiciousFlagged: order.isSuspiciousFlagged,
    isFirstTimeOrder: order.isFirstTimeOrder,
    confirmedAt: order.confirmedAt?.toISOString() ?? null,
    ackDeadlineAt: order.ackDeadlineAt?.toISOString() ?? null,
    promisedReadyAt: order.promisedReadyAt?.toISOString() ?? null,
    preparingStartedAt: order.preparingStartedAt?.toISOString() ?? null,
    readyAt: order.readyAt?.toISOString() ?? null,
    completedAt: order.completedAt?.toISOString() ?? null,
    cancelRejectReason: order.cancelRejectReason,
    createdAt: order.createdAt.toISOString(),
    ...(order.items
      ? {
          items: order.items.map((it) => ({
            id: it.id,
            name: it.itemNameSnapshot,
            unitPricePaise: it.unitPricePaiseSnapshot,
            quantity: it.quantity,
            modifiersTotalPaise: it.modifiersTotalPaise,
            taxRateBps: it.taxRateBpsSnapshot,
            cgstPaise: it.cgstPaiseSnapshot,
            sgstPaise: it.sgstPaiseSnapshot,
            lineTotalPaise: it.lineTotalPaise,
            itemNote: it.itemNote,
            modifiers: (it.modifiers ?? []).map((m) => ({
              groupName: m.groupNameSnapshot,
              optionName: m.optionNameSnapshot,
              priceDeltaPaise: m.priceDeltaPaiseSnapshot,
            })),
          })),
        }
      : {}),
    ...(order.preArrivalDetail
      ? {
          preArrival: {
            arrivalWindowStart: order.preArrivalDetail.arrivalWindowStart.toISOString(),
            arrivalWindowEnd: order.preArrivalDetail.arrivalWindowEnd.toISOString(),
            scheduledPrepAt: order.preArrivalDetail.scheduledPrepAt.toISOString(),
          },
        }
      : {}),
    ...(extra?.trackingToken ? { trackingToken: extra.trackingToken } : {}),
    ...(extra?.replayed !== undefined ? { replayed: extra.replayed } : {}),
  };
}

export interface PlacePublicOrderInput {
  cafeSlug: string;
  idempotencyKey: string;
  channel: 'TAKEAWAY' | 'TABLE_QR' | 'PRE_ARRIVAL' | 'DELIVERY';
  items: OrderItemRequestInput[];
  tableQrToken?: string | undefined;
  arrivalWindowStart?: string | undefined;
  deliveryAddress?: string | undefined;
  deliveryLandmark?: string | undefined;
  customerNote?: string | undefined;
}

export async function placePublicOrder(
  prisma: PrismaClient,
  customerAuth: CustomerAuthContext,
  input: PlacePublicOrderInput,
) {
  const cafe = await prisma.cafe.findUnique({
    where: { slug: input.cafeSlug },
    select: {
      id: true,
      slug: true,
      timezone: true,
      onlineStatus: true,
      manualOfflineOverride: true,
    },
  });
  if (!cafe) {
    throw new AppError(404, 'NOT_FOUND', 'Cafe not found.');
  }

  // Strict per-cafe session isolation: a customer session is valid ONLY for its own cafe!
  if (customerAuth.cafeId !== cafe.id) {
    throw new AppError(403, 'CAFE_ACCESS_DENIED', 'Your session is not valid for this cafe.');
  }

  // Check idempotency BEFORE offline check so a retry of an already-placed order always replays cleanly.
  const existingReplay = await prisma.order.findUnique({
    where: { cafeId_idempotencyKey: { cafeId: cafe.id, idempotencyKey: input.idempotencyKey } },
    include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
  });
  if (existingReplay) {
    if (existingReplay.customerId !== customerAuth.customerId) {
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key already used.');
    }
    return { statusCode: 200 as const, data: serializePublicOrder(existingReplay, { replayed: true }) };
  }

  // BR-19: Public ordering pauses while the cafe is offline.
  if (cafe.onlineStatus === 'OFFLINE' || cafe.manualOfflineOverride) {
    throw new AppError(
      422,
      'CAFE_OFFLINE',
      'Online ordering is temporarily paused because this cafe is offline.',
    );
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      const settings = await ensureCafeSettings(tx, cafe.id);

      if (input.channel === 'DELIVERY') {
        if (!settings.directDeliveryEnabled) {
          throw new AppError(422, 'DELIVERY_DISABLED', 'Direct delivery is not enabled for this cafe.');
        }
        if (!input.deliveryAddress || input.deliveryAddress.trim().length < 5) {
          throw new AppError(400, 'VALIDATION_ERROR', 'A delivery address is required.');
        }
      }

      if (
        (input.channel === 'TAKEAWAY' || input.channel === 'PRE_ARRIVAL') &&
        !settings.payAtPickupEnabled
      ) {
        throw new AppError(
          422,
          'PAY_AT_PICKUP_DISABLED',
          'Pay-at-pickup is currently disabled for this cafe.',
        );
      }

      // BR-06: Block new advance orders if customer has any COMPLETED order with owed balance.
      const blockingUnpaid = await tx.order.findFirst({
        where: {
          cafeId: cafe.id,
          customerId: customerAuth.customerId,
          orderStatus: 'COMPLETED',
          paymentStatus: { in: ['UNPAID', 'PARTIALLY_PAID', 'FAILED'] },
        },
        select: { id: true },
      });
      if (blockingUnpaid) {
        throw new AppError(
          409,
          'UNSETTLED_UNPAID_ORDER',
          'Please settle your previous unpaid order before placing a new order.',
          { orderId: blockingUnpaid.id },
        );
      }

      // Table QR validation
      let tableId: string | null = null;
      let tableSessionId: string | null = null;
      const now = new Date();
      if (input.channel === 'TABLE_QR') {
        if (!input.tableQrToken) {
          throw new AppError(400, 'VALIDATION_ERROR', 'tableQrToken is required for TABLE_QR orders.');
        }
        const table = await tx.cafeTable.findFirst({
          where: {
            cafeId: cafe.id,
            qrTokenHash: hashToken(input.tableQrToken),
            isActive: true,
          },
          select: { id: true },
        });
        if (!table) {
          throw new AppError(404, 'NOT_FOUND', 'Table QR code is invalid or inactive.');
        }
        tableId = table.id;
        const session = await getOrOpenTableSession(tx, cafe.id, table.id, now);
        tableSessionId = session.id;
      }

      // Authoritative published menu version (if published)
      const latestMenu = await tx.menuVersion.findFirst({
        where: { cafeId: cafe.id, isPublished: true },
        orderBy: { versionNumber: 'desc' },
        select: { id: true },
      });

      const menuMap = await loadPricableMenuMap(
        tx,
        cafe.id,
        input.items.map((i) => i.menuItemId),
      );
      const pricing = computeOrderPricing({
        requests: input.items,
        menuMap,
        taxEnabled: settings.taxEnabled,
        taxPricingMode: settings.taxPricingMode,
        defaultGstBps: settings.defaultGstBps,
        deliveryFeePaise: input.channel === 'DELIVERY' ? settings.deliveryFeePaise : 0,
      });

      // Pre-arrival 5-minute window calculation
      let arrivalWindowStart: Date | null = null;
      let arrivalWindowEnd: Date | null = null;
      let scheduledPrepAt: Date | null = null;
      if (input.channel === 'PRE_ARRIVAL') {
        if (!input.arrivalWindowStart) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            'arrivalWindowStart is required for PRE_ARRIVAL orders.',
          );
        }
        const parsedStart = new Date(input.arrivalWindowStart);
        if (Number.isNaN(parsedStart.getTime())) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Invalid arrivalWindowStart timestamp.');
        }
        arrivalWindowStart = parsedStart;
        arrivalWindowEnd = new Date(parsedStart.getTime() + 5 * 60 * 1000);
        scheduledPrepAt = new Date(
          parsedStart.getTime() - (pricing.maxPrepTimeMin + settings.prearrivalPrepBufferMin) * 60 * 1000,
        );
      }

      // BR-05: First-time customer detection
      const priorCompletedCount = await tx.order.count({
        where: {
          cafeId: cafe.id,
          customerId: customerAuth.customerId,
          orderStatus: 'COMPLETED',
        },
      });
      const isFirstTimeOrder = priorCompletedCount === 0;

      // BR-04: Suspicious order flagging (high value or too many active unpaid orders)
      const activeUnpaidCount = await tx.order.count({
        where: {
          cafeId: cafe.id,
          customerId: customerAuth.customerId,
          paymentStatus: 'UNPAID',
          orderStatus: { in: ['PENDING_ACK', 'PENDING_ACCEPTANCE', 'NOT_YET', 'PREPARING', 'READY'] },
        },
      });
      const isSuspiciousFlagged =
        pricing.totalPaise >= settings.suspiciousOrderValuePaise ||
        activeUnpaidCount >= settings.suspiciousUnpaidOrderLimit;

      const virtualDevice = await ensureVirtualOnlineDevice(tx, cafe.id);
      const businessDate = getLocalBusinessDate(cafe.timezone, now);
      const orderNumber = await generateNextOrderNumber(
        tx,
        cafe.id,
        businessDate,
        virtualDevice.deviceCode,
      );

      const rawTrackingToken = generateOpaqueToken();
      const trackingTokenHash = hashToken(rawTrackingToken);
      const ackDeadlineAt = new Date(now.getTime() + settings.deviceAckTimeoutSec * 1000);

      const orderBase = await tx.order.create({
        data: {
          cafeId: cafe.id,
          businessDate,
          orderNumber,
          channel: input.channel,
          orderStatus: 'PENDING_ACK',
          paymentStatus: 'UNPAID',
          customerId: customerAuth.customerId,
          tableId,
          tableSessionId,
          originDeviceId: virtualDevice.id,
          menuVersionId: latestMenu?.id ?? null,
          idempotencyKey: input.idempotencyKey,
          trackingTokenHash,
          subtotalPaise: pricing.subtotalPaise,
          taxTotalPaise: pricing.taxTotalPaise,
          deliveryFeePaise: pricing.deliveryFeePaise,
          totalPaise: pricing.totalPaise,
          taxPricingModeSnapshot: pricing.taxPricingModeSnapshot,
          isSuspiciousFlagged,
          isFirstTimeOrder,
          deliveryAddress: input.channel === 'DELIVERY' ? input.deliveryAddress?.trim() ?? null : null,
          deliveryLandmark: input.channel === 'DELIVERY' ? input.deliveryLandmark?.trim() ?? null : null,
          customerNote: input.customerNote?.trim() || null,
          ackDeadlineAt,
          promisedReadyAt: arrivalWindowEnd,
        },
        select: { id: true },
      });

      await insertOrderItems(tx, cafe.id, orderBase.id, pricing.items);

      let preArrivalDetail: {
        arrivalWindowStart: Date;
        arrivalWindowEnd: Date;
        scheduledPrepAt: Date;
      } | null = null;
      if (arrivalWindowStart && arrivalWindowEnd && scheduledPrepAt) {
        preArrivalDetail = await tx.preArrivalDetail.create({
          data: {
            orderId: orderBase.id,
            cafeId: cafe.id,
            arrivalWindowStart,
            arrivalWindowEnd,
            scheduledPrepAt,
          },
          select: {
            arrivalWindowStart: true,
            arrivalWindowEnd: true,
            scheduledPrepAt: true,
          },
        });
      }

      await tx.orderStatusEvent.create({
        data: {
          cafeId: cafe.id,
          orderId: orderBase.id,
          fromStatus: null,
          toStatus: 'PENDING_ACK',
          actorType: 'customer',
        },
      });

      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderBase.id },
        include: { items: { include: { modifiers: true } } },
      });

      return { order: { ...order, preArrivalDetail }, rawTrackingToken };
    });

    return {
      statusCode: 201 as const,
      data: serializePublicOrder(created.order, { trackingToken: created.rawTrackingToken }),
    };
  } catch (err) {
    // Handle simultaneous duplicate Idempotency-Key race cleanly via DB UNIQUE violation!
    if (isUniqueConstraintError(err)) {
      const winner = await prisma.order.findUnique({
        where: { cafeId_idempotencyKey: { cafeId: cafe.id, idempotencyKey: input.idempotencyKey } },
        include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
      });
      if (winner) {
        if (winner.customerId !== customerAuth.customerId) {
          throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key already used.');
        }
        return { statusCode: 200 as const, data: serializePublicOrder(winner, { replayed: true }) };
      }
    }
    throw err;
  }
}

export interface CreateCounterOrderInput {
  idempotencyKey: string;
  items: OrderItemRequestInput[];
  deviceId?: string | undefined;
  customerPhone?: string | undefined;
  customerName?: string | undefined;
  customerNote?: string | undefined;
}

export async function createCounterOrder(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: CreateCounterOrderInput,
) {
  const existingReplay = await prisma.order.findUnique({
    where: {
      cafeId_idempotencyKey: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
    },
    include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
  });
  if (existingReplay) {
    return { statusCode: 200 as const, data: serializePublicOrder(existingReplay, { replayed: true }) };
  }

  try {
    const order = await prisma.$transaction(async (tx) => {
      const cafe = await tx.cafe.findUniqueOrThrow({
        where: { id: auth.activeCafeId },
        select: { id: true, timezone: true },
      });
      const settings = await ensureCafeSettings(tx, cafe.id);
      const now = new Date();

      // Optional counter phone capture (does NOT require OTP, stored as UNVERIFIED_COUNTER).
      let customerId: string | null = null;
      if (input.customerPhone) {
        const phoneNormalized = normalizePhone(input.customerPhone);
        const existingCust = await tx.customer.findFirst({
          where: {
            cafeId: cafe.id,
            phoneNormalized,
            erasedAt: null,
            phoneVerificationStatus: { not: 'ANONYMIZED' },
          },
          select: { id: true },
        });
        if (existingCust) {
          customerId = existingCust.id;
        } else {
          const createdCust = await tx.customer.create({
            data: {
              cafeId: cafe.id,
              phoneNormalized,
              displayName: input.customerName?.trim() || null,
              phoneVerificationStatus: 'UNVERIFIED_COUNTER',
            },
            select: { id: true },
          });
          customerId = createdCust.id;
        }
      }

      let deviceId: string;
      let deviceCode: string;
      if (input.deviceId) {
        const dev = await tx.device.findFirst({
          where: { id: input.deviceId, cafeId: cafe.id, status: 'ACTIVE' },
          select: { id: true, deviceCode: true },
        });
        if (!dev) {
          throw new AppError(404, 'NOT_FOUND', 'Active device not found in this cafe.');
        }
        deviceId = dev.id;
        deviceCode = dev.deviceCode;
      } else {
        const vDev = await ensureVirtualOnlineDevice(tx, cafe.id);
        deviceId = vDev.id;
        deviceCode = vDev.deviceCode;
      }

      const latestMenu = await tx.menuVersion.findFirst({
        where: { cafeId: cafe.id, isPublished: true },
        orderBy: { versionNumber: 'desc' },
        select: { id: true },
      });

      const menuMap = await loadPricableMenuMap(
        tx,
        cafe.id,
        input.items.map((i) => i.menuItemId),
      );
      const pricing = computeOrderPricing({
        requests: input.items,
        menuMap,
        taxEnabled: settings.taxEnabled,
        taxPricingMode: settings.taxPricingMode,
        defaultGstBps: settings.defaultGstBps,
        deliveryFeePaise: 0,
      });

      const businessDate = getLocalBusinessDate(cafe.timezone, now);
      const orderNumber = await generateNextOrderNumber(tx, cafe.id, businessDate, deviceCode);
      const receiptQrTokenHash = hashToken(generateOpaqueToken());

      const createdBase = await tx.order.create({
        data: {
          cafeId: cafe.id,
          businessDate,
          orderNumber,
          channel: 'COUNTER',
          orderStatus: 'PREPARING', // Counter orders go straight to "Make now" (never QUEUED!)
          paymentStatus: 'UNPAID',
          customerId,
          originDeviceId: deviceId,
          menuVersionId: latestMenu?.id ?? null,
          idempotencyKey: input.idempotencyKey,
          receiptQrTokenHash,
          subtotalPaise: pricing.subtotalPaise,
          taxTotalPaise: pricing.taxTotalPaise,
          deliveryFeePaise: 0,
          totalPaise: pricing.totalPaise,
          taxPricingModeSnapshot: pricing.taxPricingModeSnapshot,
          createdByUserId: auth.userId,
          customerNote: input.customerNote?.trim() || null,
          confirmedAt: now,
          preparingStartedAt: now,
        },
        select: { id: true },
      });

      await insertOrderItems(tx, cafe.id, createdBase.id, pricing.items);

      await tx.orderStatusEvent.create({
        data: {
          cafeId: cafe.id,
          orderId: createdBase.id,
          fromStatus: null,
          toStatus: 'PREPARING',
          actorType: 'staff',
          actorUserId: auth.userId,
          deviceId,
        },
      });

      return tx.order.findUniqueOrThrow({
        where: { id: createdBase.id },
        include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
      });
    });

    return { statusCode: 201 as const, data: serializePublicOrder(order) };
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const winner = await prisma.order.findUnique({
        where: {
          cafeId_idempotencyKey: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
        },
        include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
      });
      if (winner) {
        return { statusCode: 200 as const, data: serializePublicOrder(winner, { replayed: true }) };
      }
    }
    throw err;
  }
}

export async function listCustomerOrders(prisma: PrismaClient, auth: CustomerAuthContext) {
  const orders = await prisma.order.findMany({
    where: { cafeId: auth.cafeId, customerId: auth.customerId },
    include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  return orders.map((o) => serializePublicOrder(o));
}

export async function getOrderByTrackingToken(
  prisma: PrismaClient,
  rawTrackingToken: string,
  customerAuth?: CustomerAuthContext,
) {
  const order = await prisma.order.findUnique({
    where: { trackingTokenHash: hashToken(rawTrackingToken) },
    include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
  });
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found.');
  }
  // If a customer cookie is supplied, enforce strict ownership (never leak another customer's order).
  if (
    customerAuth &&
    (order.cafeId !== customerAuth.cafeId || order.customerId !== customerAuth.customerId)
  ) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found.');
  }
  return serializePublicOrder(order);
}

export async function cancelOrderByCustomer(
  prisma: PrismaClient,
  customerAuth: CustomerAuthContext,
  rawTrackingToken: string,
  note?: string,
) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { trackingTokenHash: hashToken(rawTrackingToken) },
      include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    });
    if (!order || order.cafeId !== customerAuth.cafeId || order.customerId !== customerAuth.customerId) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found.');
    }

    // Lock order row to serialize concurrent status transitions.
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
    const locked = await tx.order.findUniqueOrThrow({ where: { id: order.id } });

    if (!isCustomerCancellable(locked.orderStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Order cannot be cancelled by customer once in ${locked.orderStatus}.`,
      );
    }

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: 'CANCELLED',
        paymentStatus: locked.paymentStatus === 'UNPAID' ? 'VOIDED' : locked.paymentStatus,
        cancelRejectReason: 'CUSTOMER_CANCELLED',
        cancelRejectNote: note?.trim() || null,
      },
      include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    });

    await tx.orderStatusEvent.create({
      data: {
        cafeId: locked.cafeId,
        orderId: locked.id,
        fromStatus: locked.orderStatus,
        toStatus: 'CANCELLED',
        actorType: 'customer',
        reason: note?.trim() || 'CUSTOMER_CANCELLED',
      },
    });

    return serializePublicOrder(updated);
  });
}

export async function listStaffOrders(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  statusFilter?: OrderStatus,
) {
  const orders = await prisma.order.findMany({
    where: {
      cafeId: auth.activeCafeId,
      ...(statusFilter ? { orderStatus: statusFilter } : {}),
    },
    include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  return orders.map((o) => serializePublicOrder(o));
}

export async function getStaffOrderById(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, cafeId: auth.activeCafeId },
    include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
  });
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found.');
  }
  return serializePublicOrder(order);
}

async function lockStaffOrder(tx: TxClient, cafeId: string, orderId: string) {
  const found = await tx.order.findFirst({
    where: { id: orderId, cafeId },
    select: { id: true },
  });
  if (!found) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found.');
  }
  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${found.id}::uuid FOR UPDATE`;
  return tx.order.findUniqueOrThrow({
    where: { id: found.id },
    include: { preArrivalDetail: true },
  });
}

export async function ackOrder(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
  deviceId?: string,
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    if (locked.orderStatus !== 'PENDING_ACK') {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot acknowledge order in status ${locked.orderStatus}.`,
      );
    }

    const now = new Date();
    if (locked.ackDeadlineAt && locked.ackDeadlineAt <= now) {
      throw new AppError(409, 'ORDER_ACK_EXPIRED', 'Acknowledgement window has expired.');
    }

    if (deviceId) {
      const dev = await tx.device.findFirst({
        where: { id: deviceId, cafeId: auth.activeCafeId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!dev) {
        throw new AppError(404, 'NOT_FOUND', 'Active device not found in this cafe.');
      }
    }

    const nextStatus = resolvePostAckStatus({
      channel: locked.channel,
      isFirstTimeOrder: locked.isFirstTimeOrder,
      isSuspiciousFlagged: locked.isSuspiciousFlagged,
      scheduledPrepAt: locked.preArrivalDetail?.scheduledPrepAt ?? null,
      now,
    });
    assertTransitionAllowed(locked.orderStatus, nextStatus, locked.channel);

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: nextStatus,
        ackDeviceId: deviceId ?? null,
        deviceAcknowledgedAt: now,
        confirmedAt: now,
        ...(nextStatus === 'PREPARING' ? { preparingStartedAt: now } : {}),
      },
      include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    });

    await tx.orderStatusEvent.create({
      data: {
        cafeId: locked.cafeId,
        orderId: locked.id,
        fromStatus: 'PENDING_ACK',
        toStatus: nextStatus,
        actorType: 'device',
        actorUserId: auth.userId,
        deviceId: deviceId ?? null,
      },
    });

    return serializePublicOrder(updated);
  });
}

export async function acceptOrder(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    const now = new Date();
    const nextStatus = resolveAcceptedStatus(locked.preArrivalDetail?.scheduledPrepAt ?? null, now);
    assertTransitionAllowed(locked.orderStatus, nextStatus, locked.channel);

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: nextStatus,
        ...(nextStatus === 'PREPARING' ? { preparingStartedAt: now } : {}),
      },
      include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    });

    await tx.orderStatusEvent.create({
      data: {
        cafeId: locked.cafeId,
        orderId: locked.id,
        fromStatus: locked.orderStatus,
        toStatus: nextStatus,
        actorType: 'staff',
        actorUserId: auth.userId,
      },
    });

    return serializePublicOrder(updated);
  });
}

export async function rejectOrder(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
  reason: CancelRejectReason,
  note?: string,
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    assertTransitionAllowed(locked.orderStatus, 'REJECTED', locked.channel);

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: 'REJECTED',
        paymentStatus: locked.paymentStatus === 'UNPAID' ? 'VOIDED' : locked.paymentStatus,
        cancelRejectReason: reason,
        cancelRejectNote: note?.trim() || null,
      },
      include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    });

    await tx.orderStatusEvent.create({
      data: {
        cafeId: locked.cafeId,
        orderId: locked.id,
        fromStatus: locked.orderStatus,
        toStatus: 'REJECTED',
        actorType: 'staff',
        actorUserId: auth.userId,
        reason: note?.trim() || reason,
      },
    });

    return serializePublicOrder(updated);
  });
}

export async function transitionOrderByStaff(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
  toStatus: 'PREPARING' | 'READY' | 'OUT_FOR_DELIVERY' | 'COMPLETED',
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    assertTransitionAllowed(locked.orderStatus, toStatus, locked.channel);
    const now = new Date();

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: toStatus,
        ...(toStatus === 'PREPARING' ? { preparingStartedAt: now } : {}),
        ...(toStatus === 'READY' ? { readyAt: now } : {}),
        ...(toStatus === 'COMPLETED' ? { completedAt: now } : {}),
      },
      include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    });

    // Clear ephemeral location ping fields if present when reaching READY/COMPLETED.
    if (locked.preArrivalDetail && (toStatus === 'READY' || toStatus === 'COMPLETED')) {
      await tx.preArrivalDetail.update({
        where: { orderId: locked.id },
        data: { isApproaching: false, approxDistanceMeters: null, lastLocationPingAt: null },
      });
    }

    await tx.orderStatusEvent.create({
      data: {
        cafeId: locked.cafeId,
        orderId: locked.id,
        fromStatus: locked.orderStatus,
        toStatus,
        actorType: 'staff',
        actorUserId: auth.userId,
      },
    });

    return serializePublicOrder(updated);
  });
}

export async function cancelOrderByStaff(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
  reason: CancelRejectReason,
  note: string,
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    assertTransitionAllowed(locked.orderStatus, 'CANCELLED', locked.channel);

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: 'CANCELLED',
        paymentStatus: locked.paymentStatus === 'UNPAID' ? 'VOIDED' : locked.paymentStatus,
        cancelRejectReason: reason,
        cancelRejectNote: note.trim(),
      },
      include: { items: { include: { modifiers: true } }, preArrivalDetail: true },
    });

    await tx.orderStatusEvent.create({
      data: {
        cafeId: locked.cafeId,
        orderId: locked.id,
        fromStatus: locked.orderStatus,
        toStatus: 'CANCELLED',
        actorType: 'staff',
        actorUserId: auth.userId,
        reason: note.trim(),
      },
    });

    await writeAuditLog(tx, {
      cafeId: locked.cafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'order.cancelled_by_staff',
      entityType: 'order',
      entityId: locked.id,
      reason: note.trim(),
      metadata: {
        fromStatus: locked.orderStatus,
        cancelRejectReason: reason,
      },
    });

    return serializePublicOrder(updated);
  });
}

export async function closeTableSessionManually(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  tableId: string,
) {
  return prisma.$transaction(async (tx) => {
    const table = await tx.cafeTable.findFirst({
      where: { id: tableId, cafeId: auth.activeCafeId },
      select: { id: true },
    });
    if (!table) {
      throw new AppError(404, 'NOT_FOUND', 'Table not found.');
    }

    const session = await tx.tableSession.findFirst({
      where: { cafeId: auth.activeCafeId, tableId, closedAt: null },
    });
    if (!session) {
      throw new AppError(404, 'NOT_FOUND', 'No active session on this table.');
    }

    const updated = await tx.tableSession.update({
      where: { id: session.id },
      data: { closedAt: new Date(), closedReason: 'STAFF_CLOSED' },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'table_session.closed_manually',
      entityType: 'table_session',
      entityId: session.id,
    });

    return updated;
  });
}

/**
 * Durable 60s ACK expiry ticker: transitions PENDING_ACK orders past ack_deadline_at
 * directly to EXPIRED (CAFE_DEVICE_NO_ACK) using FOR UPDATE SKIP LOCKED.
 */
export async function runOrderAckExpiry(
  prisma: PrismaClient,
  now = new Date(),
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const due = await tx.$queryRaw<
      Array<{ id: string; cafe_id: string; payment_status: string }>
    >`
      SELECT id, cafe_id, payment_status
      FROM orders
      WHERE order_status = 'PENDING_ACK'
        AND ack_deadline_at IS NOT NULL
        AND ack_deadline_at <= ${now}
      ORDER BY ack_deadline_at ASC
      LIMIT 100
      FOR UPDATE SKIP LOCKED
    `;

    for (const row of due) {
      await tx.order.update({
        where: { id: row.id },
        data: {
          orderStatus: 'EXPIRED',
          ...(row.payment_status === 'UNPAID' ? { paymentStatus: 'VOIDED' } : {}),
          cancelRejectReason: 'CAFE_DEVICE_NO_ACK',
        },
      });
      await tx.orderStatusEvent.create({
        data: {
          cafeId: row.cafe_id,
          orderId: row.id,
          fromStatus: 'PENDING_ACK',
          toStatus: 'EXPIRED',
          actorType: 'system',
          reason: 'CAFE_DEVICE_NO_ACK',
        },
      });
    }
    return due.length;
  });
}

/**
 * Durable table session auto-close ticker:
 * - Closes settled sessions after tableSessionSettledCloseMin (ALL_ORDERS_SETTLED).
 * - Closes idle sessions after tableSessionIdleCloseMin (IDLE_TIMEOUT).
 */
export async function runTableSessionAutoClose(
  prisma: PrismaClient,
  now = new Date(),
): Promise<number> {
  const openSessions = await prisma.tableSession.findMany({
    where: { closedAt: null },
    include: {
      cafe: { select: { settings: true } },
      orders: {
        select: { orderStatus: true, paymentStatus: true },
      },
    },
    take: 200,
  });

  let closedCount = 0;
  for (const s of openSessions) {
    const settledGraceMin = s.cafe.settings?.tableSessionSettledCloseMin ?? 15;
    const idleGraceMin = s.cafe.settings?.tableSessionIdleCloseMin ?? 120;
    const ageMin = (now.getTime() - s.lastActivityAt.getTime()) / 60_000;

    const liveOrders = s.orders.filter(
      (o) => !['CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.orderStatus),
    );
    const allSettled =
      liveOrders.length > 0 &&
      liveOrders.every(
        (o) =>
          o.orderStatus === 'COMPLETED' &&
          (o.paymentStatus === 'PAID' || o.paymentStatus === 'WAIVED'),
      );

    let reason: 'ALL_ORDERS_SETTLED' | 'IDLE_TIMEOUT' | null = null;
    if (allSettled && ageMin >= settledGraceMin) {
      reason = 'ALL_ORDERS_SETTLED';
    } else if (ageMin >= idleGraceMin) {
      reason = 'IDLE_TIMEOUT';
    }

    if (reason) {
      const updated = await prisma.tableSession.updateMany({
        where: { id: s.id, closedAt: null },
        data: { closedAt: now, closedReason: reason },
      });
      closedCount += updated.count;
    }
  }
  return closedCount;
}
