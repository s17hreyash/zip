import type {
  CancelRejectReason,
  OrderChannel,
  OrderStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import {
  deriveTrackingToken,
  generateOpaqueToken,
  hashToken,
} from '../../shared/crypto.js';
import { normalizePhone } from '../../shared/phone.js';
import { AppError, type CustomerAuthContext, type StaffAuthContext } from '../../shared/types.js';
import { writeAuditLog } from '../audit/audit.service.js';
import {
  allocateDiscountAcrossLines,
  derivePaymentStatus,
  isTerminalVoidOrderStatus,
} from '../billing/payment-status.js';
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

const STAFF_ORDER_INCLUDE = {
  items: { include: { modifiers: true } },
  preArrivalDetail: true,
  table: { select: { tableLabel: true } },
  customer: { select: { displayName: true, phoneNormalized: true } },
  payments: { select: { method: true, status: true, amountPaise: true } },
} as const;

const PUBLIC_ORDER_INCLUDE = {
  items: { include: { modifiers: true } },
  preArrivalDetail: true,
} as const;

interface PublishedSnapshotJson {
  categories?: Array<{ id: string; name: string; sortOrder: number }>;
  items?: Array<{
    id: string;
    categoryId: string;
    name: string;
    basePricePaise: number;
    gstRateBps: number | null;
    hsnSacCode: string | null;
    prepTimeMin: number;
    isAvailable: boolean;
    modifierGroupIds?: string[];
  }>;
  modifierGroups?: Array<{
    id: string;
    name: string;
    minSelect: number;
    maxSelect: number;
    options?: Array<{
      id: string;
      name: string;
      priceDeltaPaise: number;
      isAvailable: boolean;
    }>;
  }>;
}

function isUniqueConstraintError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002');
}

function getLocalBusinessDate(timezone: string, now: Date): Date {
  const dateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return new Date(`${dateStr}T00:00:00.000Z`);
}

function getLocalDayAndMinutes(timezone: string, dt: Date): { dayOfWeek: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(dt);
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const wk = parts.find((p) => p.type === 'weekday')?.value ?? 'Sun';
  let hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  if (hour === 24) hour = 0;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return {
    dayOfWeek: weekdayMap[wk] ?? 0,
    minutes: hour * 60 + minute,
  };
}

function timeDateToMinutes(timeDate: Date | null): number | null {
  if (!timeDate) return null;
  return timeDate.getUTCHours() * 60 + timeDate.getUTCMinutes();
}

function computeCanonicalOrderRequestHash(input: {
  customerId: string;
  channel: string;
  tableQrToken?: string | undefined;
  arrivalWindowStart?: string | undefined;
  deliveryAddress?: string | undefined;
  deliveryLandmark?: string | undefined;
  customerNote?: string | undefined;
  items: OrderItemRequestInput[];
}): string {
  const canonicalItems = [...input.items]
    .map((it) => ({
      menuItemId: it.menuItemId,
      quantity: it.quantity,
      modifierOptionIds: [...new Set(it.modifierOptionIds)].sort(),
      itemNote: it.itemNote?.trim() || '',
    }))
    .sort((a, b) =>
      `${a.menuItemId}:${a.modifierOptionIds.join(',')}:${a.itemNote}`.localeCompare(
        `${b.menuItemId}:${b.modifierOptionIds.join(',')}:${b.itemNote}`,
      ),
    );

  const canonical = JSON.stringify({
    customerId: input.customerId,
    channel: input.channel,
    tableQrTokenHash: input.tableQrToken ? hashToken(input.tableQrToken) : '',
    arrivalWindowStart: input.arrivalWindowStart ?? '',
    deliveryAddress: input.deliveryAddress?.trim() ?? '',
    deliveryLandmark: input.deliveryLandmark?.trim() ?? '',
    customerNote: input.customerNote?.trim() ?? '',
    items: canonicalItems,
  });

  return hashToken(canonical);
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

  await tx.$queryRaw`SELECT id FROM cafes WHERE id = ${cafeId}::uuid FOR UPDATE`;
  const retry = await tx.device.findFirst({
    where: { cafeId, isVirtualOnline: true },
    select: { id: true, deviceCode: true },
  });
  if (retry) return retry;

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

async function resolvePhysicalStaffDevice(
  tx: TxClient,
  cafeId: string,
  requestedDeviceId?: string,
): Promise<{ id: string; deviceCode: string }> {
  if (requestedDeviceId) {
    const dev = await tx.device.findFirst({
      where: { id: requestedDeviceId, cafeId, status: 'ACTIVE' },
      select: { id: true, deviceCode: true, isVirtualOnline: true },
    });
    if (!dev) {
      throw new AppError(404, 'NOT_FOUND', 'Active device not found in this cafe.');
    }
    if (dev.isVirtualOnline) {
      throw new AppError(
        400,
        'VIRTUAL_DEVICE_NOT_ALLOWED',
        'Staff orders cannot use the virtual online device. Select a physical device.',
      );
    }
    return { id: dev.id, deviceCode: dev.deviceCode };
  }

  const physical = await tx.device.findFirst({
    where: { cafeId, status: 'ACTIVE', isVirtualOnline: false },
    orderBy: { createdAt: 'asc' },
    select: { id: true, deviceCode: true },
  });
  if (!physical) {
    throw new AppError(
      422,
      'NO_PHYSICAL_DEVICE',
      'No active physical device is registered for this cafe. Add a device in Setup.',
    );
  }
  return physical;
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

/**
 * Builds a pricable menu map strictly from an immutable published MenuVersion snapshot,
 * overlaying LIVE availability/archive flags so 86'd items and options block immediately
 * without requiring a republish. Unpublished draft items are NEVER present in the map.
 */
async function buildMenuMapFromSnapshot(
  tx: TxClient,
  cafeId: string,
  snapshotRaw: Prisma.JsonValue,
): Promise<Map<string, PricableMenuItem>> {
  const snapshot = (snapshotRaw ?? {}) as PublishedSnapshotJson;
  const snapItems = snapshot.items ?? [];
  const snapGroups = snapshot.modifierGroups ?? [];
  const groupMap = new Map(snapGroups.map((g) => [g.id, g]));

  const itemIds = snapItems.map((i) => i.id);
  const optionIds = snapGroups.flatMap((g) => (g.options ?? []).map((o) => o.id));
  const groupIds = snapGroups.map((g) => g.id);

  const [liveItems, liveOptions, liveGroups] = await Promise.all([
    itemIds.length > 0
      ? tx.menuItem.findMany({
          where: { cafeId, id: { in: itemIds } },
          select: { id: true, isAvailable: true, isArchived: true },
        })
      : Promise.resolve([]),
    optionIds.length > 0
      ? tx.modifierOption.findMany({
          where: { cafeId, id: { in: optionIds } },
          select: { id: true, isAvailable: true, isArchived: true },
        })
      : Promise.resolve([]),
    groupIds.length > 0
      ? tx.modifierGroup.findMany({
          where: { cafeId, id: { in: groupIds } },
          select: { id: true, isArchived: true },
        })
      : Promise.resolve([]),
  ]);

  const liveItemMap = new Map(liveItems.map((i) => [i.id, i]));
  const liveOptMap = new Map(liveOptions.map((o) => [o.id, o]));
  const liveGrpMap = new Map(liveGroups.map((g) => [g.id, g]));

  const map = new Map<string, PricableMenuItem>();
  for (const si of snapItems) {
    const liveItem = liveItemMap.get(si.id);
    const isArchived = liveItem ? liveItem.isArchived : true;
    const isAvailable = liveItem ? liveItem.isAvailable && !isArchived : false;

    const attachedGroups = [];
    const availableOptions = [];
    for (const gid of si.modifierGroupIds ?? []) {
      const sg = groupMap.get(gid);
      if (!sg) continue;
      const liveGrp = liveGrpMap.get(gid);
      const grpArchived = liveGrp ? liveGrp.isArchived : false;
      attachedGroups.push({
        id: sg.id,
        name: sg.name,
        minSelect: sg.minSelect,
        maxSelect: sg.maxSelect,
        isArchived: grpArchived,
      });
      for (const so of sg.options ?? []) {
        const liveOpt = liveOptMap.get(so.id);
        const optArchived = grpArchived || (liveOpt ? liveOpt.isArchived : true);
        const optAvailable = liveOpt ? liveOpt.isAvailable && !optArchived : false;
        availableOptions.push({
          id: so.id,
          groupId: sg.id,
          groupName: sg.name,
          name: so.name,
          priceDeltaPaise: so.priceDeltaPaise,
          isAvailable: optAvailable,
          isArchived: optArchived,
        });
      }
    }

    map.set(si.id, {
      id: si.id,
      name: si.name,
      basePricePaise: si.basePricePaise,
      gstRateBps: si.gstRateBps,
      hsnSacCode: si.hsnSacCode,
      prepTimeMin: si.prepTimeMin,
      isAvailable,
      isArchived,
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

/**
 * Serializes opening/reusing a TableSession by locking the CafeTable row FOR UPDATE
 * BEFORE querying for an active session. Prevents P2002 unique violations inside an
 * active PostgreSQL transaction.
 *
 * If the existing open session has ALREADY been invoiced, it is closed with
 * NEW_SESSION_REPLACED (remaining payable!) and a brand-new session is created so
 * subsequent orders (including simultaneous ones) share the new session cleanly.
 */
async function getOrOpenTableSession(tx: TxClient, cafeId: string, tableId: string, now: Date) {
  await tx.$queryRaw`SELECT id FROM cafe_tables WHERE id = ${tableId}::uuid AND cafe_id = ${cafeId}::uuid FOR UPDATE`;

  const existing = await tx.tableSession.findFirst({
    where: { cafeId, tableId, closedAt: null },
    include: { invoices: { select: { id: true }, take: 1 } },
  });
  if (existing) {
    if (existing.invoices.length === 0) {
      return tx.tableSession.update({
        where: { id: existing.id },
        data: { lastActivityAt: now, billPrintedAt: null },
      });
    }
    await tx.tableSession.update({
      where: { id: existing.id },
      data: { closedAt: now, closedReason: 'NEW_SESSION_REPLACED' },
    });
  }
  return tx.tableSession.create({
    data: {
      cafeId,
      tableId,
      openedAt: now,
      lastActivityAt: now,
    },
  });
}

async function assertOrderNotInvoiced(
  tx: TxClient,
  cafeId: string,
  orderId: string,
  tableSessionId: string | null,
): Promise<void> {
  const standaloneInvoice = await tx.invoice.findFirst({
    where: { cafeId, orderId },
    select: { id: true, invoiceNumber: true },
  });
  if (standaloneInvoice) {
    throw new AppError(
      409,
      'INVOICED_ORDER_CANNOT_BE_CANCELLED',
      'This order has already been invoiced and cannot be cancelled because credit notes are not yet supported.',
      { invoiceNumber: standaloneInvoice.invoiceNumber },
    );
  }
  if (tableSessionId) {
    const sessionInvoice = await tx.invoice.findFirst({
      where: { cafeId, tableSessionId },
      select: { id: true, invoiceNumber: true },
    });
    if (sessionInvoice) {
      throw new AppError(
        409,
        'INVOICED_ORDER_CANNOT_BE_CANCELLED',
        'This table session has already been invoiced and its orders cannot be cancelled because credit notes are not yet supported.',
        { invoiceNumber: sessionInvoice.invoiceNumber },
      );
    }
  }
}

async function resolveVoidedOrderPaymentStatus(
  tx: TxClient,
  cafeId: string,
  orderId: string,
  currentPaymentStatus: Prisma.OrderGetPayload<{ select: { paymentStatus: true } }>['paymentStatus'],
): Promise<Prisma.OrderGetPayload<{ select: { paymentStatus: true } }>['paymentStatus']> {
  const payments = await tx.payment.findMany({
    where: { cafeId, orderId },
    include: { refunds: true },
  });
  const paidSum = payments
    .filter((p) => p.status === 'PAID')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const refundedSum = payments.reduce(
    (sum, p) => sum + p.refunds.reduce((rs, r) => rs + r.amountPaise, 0),
    0,
  );
  if (
    currentPaymentStatus === 'PAID' ||
    currentPaymentStatus === 'PARTIALLY_PAID' ||
    paidSum > refundedSum
  ) {
    return 'REFUND_PENDING';
  }
  if (currentPaymentStatus === 'UNPAID') {
    return 'VOIDED';
  }
  return currentPaymentStatus;
}

/**
 * Reconciles a table session's discount & paymentStatus whenever one of its orders
 * transitions to CANCELLED, REJECTED, or EXPIRED so the session never retains an
 * invalid FLAT_PAISE discount > remaining subtotal that would block billing!
 */
async function reconcileTableSessionAfterOrderVoid(
  tx: TxClient,
  cafeId: string,
  tableSessionId: string,
  actor: { userId?: string | null; role?: string | null; reason: string },
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM table_sessions WHERE id = ${tableSessionId}::uuid AND cafe_id = ${cafeId}::uuid FOR UPDATE`;
  const session = await tx.tableSession.findUniqueOrThrow({
    where: { id: tableSessionId },
    include: {
      orders: { include: { items: true } },
      payments: { include: { refunds: true } },
    },
  });

  const activeOrders = session.orders.filter(
    (o) => !['CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.orderStatus),
  );
  const activeSubtotal = activeOrders.reduce(
    (sum, o) =>
      sum +
      o.items.reduce(
        (isum, i) =>
          isum +
          (i.unitPricePaiseSnapshot + i.modifiersTotalPaise) * Math.max(0, i.quantity - i.removedQuantity),
        0,
      ),
    0,
  );

  let nextDiscountType = session.discountType;
  let nextDiscountValue = session.discountValue;
  let nextDiscountPaise = session.discountPaise;
  let nextDiscountReason = session.discountReason;
  let nextDiscountBy = session.discountAppliedByUserId;
  let discountChanged = false;

  if (activeOrders.length === 0 || activeSubtotal === 0) {
    if (session.discountPaise > 0 || session.discountType !== null) {
      discountChanged = true;
    }
    nextDiscountType = null;
    nextDiscountValue = null;
    nextDiscountPaise = 0;
    nextDiscountReason = null;
    nextDiscountBy = null;
  } else if (session.discountType === 'FLAT_PAISE') {
    const rawVal = session.discountValue ?? 0;
    if (rawVal > activeSubtotal) {
      nextDiscountValue = activeSubtotal;
      nextDiscountPaise = activeSubtotal;
      discountChanged = true;
    }
  } else if (session.discountType === 'PERCENT_BPS') {
    const rawVal = session.discountValue ?? 0;
    const recomputed = Math.min(activeSubtotal, Math.round((activeSubtotal * rawVal) / 10000));
    if (recomputed !== session.discountPaise) {
      nextDiscountPaise = recomputed;
      discountChanged = true;
    }
  }

  const paidSum = session.payments
    .filter((p) => p.status === 'PAID')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const waivedSum = session.payments
    .filter((p) => p.status === 'WAIVED')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const refundedSum = session.payments.reduce(
    (sum, p) => sum + p.refunds.reduce((rs, r) => rs + r.amountPaise, 0),
    0,
  );

  const deliverySum = activeOrders.reduce((sum, o) => sum + o.deliveryFeePaise, 0);
  const activeTax = activeOrders.reduce((sum, o) => {
    if (activeSubtotal === 0) return sum;
    const oBase = o.items.reduce(
      (isum, i) =>
        isum +
        (i.unitPricePaiseSnapshot + i.modifiersTotalPaise) * Math.max(0, i.quantity - i.removedQuantity),
      0,
    );
    const ratio = oBase / activeSubtotal;
    const netBase = Math.max(0, oBase - Math.round(nextDiscountPaise * ratio));
    return (
      sum +
      o.items.reduce((tsum, i) => {
        const activeQty = Math.max(0, i.quantity - i.removedQuantity);
        if (i.taxRateBpsSnapshot <= 0 || oBase <= 0 || activeQty <= 0) return tsum;
        const iBase = (i.unitPricePaiseSnapshot + i.modifiersTotalPaise) * activeQty;
        const iNet = Math.max(0, Math.round((netBase * iBase) / oBase));
        return (
          tsum +
          (o.taxPricingModeSnapshot === 'EXCLUSIVE'
            ? Math.round((iNet * i.taxRateBpsSnapshot) / 10000)
            : 0)
        );
      }, 0)
    );
  }, 0);
  const netSessionTotal = Math.max(0, activeSubtotal - nextDiscountPaise + activeTax + deliverySum);

  let nextPaymentStatus = session.paymentStatus;
  if (session.payments.some((p) => p.status === 'REFUND_PENDING')) {
    nextPaymentStatus = 'REFUND_PENDING';
  } else if (paidSum > 0 && refundedSum >= paidSum) {
    nextPaymentStatus = 'REFUNDED';
  } else if (activeOrders.length === 0) {
    nextPaymentStatus = paidSum > refundedSum ? 'REFUND_PENDING' : 'VOIDED';
  } else if (paidSum > netSessionTotal && paidSum > refundedSum) {
    nextPaymentStatus = 'REFUND_PENDING';
  } else if (paidSum >= netSessionTotal) {
    nextPaymentStatus = 'PAID';
  } else if (paidSum + waivedSum >= netSessionTotal && waivedSum > 0) {
    nextPaymentStatus = 'WAIVED';
  } else if (paidSum > 0) {
    nextPaymentStatus = 'PARTIALLY_PAID';
  }

  await tx.tableSession.update({
    where: { id: session.id },
    data: {
      discountType: nextDiscountType,
      discountValue: nextDiscountValue,
      discountPaise: nextDiscountPaise,
      discountReason: nextDiscountReason,
      discountAppliedByUserId: nextDiscountBy,
      paymentStatus: nextPaymentStatus,
      billPrintedAt: null,
      lastActivityAt: new Date(),
    },
  });

  if (activeOrders.length > 0) {
    await tx.order.updateMany({
      where: {
        cafeId,
        tableSessionId: session.id,
        orderStatus: { notIn: ['CANCELLED', 'REJECTED', 'EXPIRED'] },
      },
      data: { paymentStatus: nextPaymentStatus },
    });
  }

  if (discountChanged) {
    await writeAuditLog(tx, {
      cafeId,
      actorUserId: actor.userId ?? null,
      actorRole: actor.role ?? null,
      action: 'table_session.discount_adjusted_on_cancel',
      entityType: 'table_session',
      entityId: session.id,
      reason: actor.reason,
      metadata: {
        beforeDiscountPaise: session.discountPaise,
        afterDiscountPaise: nextDiscountPaise,
        remainingActiveSubtotalPaise: activeSubtotal,
      },
    });
  }
}

async function validateArrivalWindow(
  tx: TxClient,
  cafeId: string,
  timezone: string,
  rawArrivalStart: string,
  now: Date,
): Promise<{ arrivalWindowStart: Date; arrivalWindowEnd: Date }> {
  const arrivalWindowStart = new Date(rawArrivalStart);
  if (Number.isNaN(arrivalWindowStart.getTime())) {
    throw new AppError(400, 'INVALID_ARRIVAL_WINDOW', 'Invalid arrivalWindowStart timestamp.');
  }
  if (arrivalWindowStart.getTime() <= now.getTime()) {
    throw new AppError(400, 'INVALID_ARRIVAL_WINDOW', 'Arrival time cannot be in the past.');
  }
  if (arrivalWindowStart.getTime() > now.getTime() + 24 * 60 * 60 * 1000) {
    throw new AppError(
      400,
      'INVALID_ARRIVAL_WINDOW',
      'Arrival time cannot be more than 24 hours ahead.',
    );
  }
  const arrivalWindowEnd = new Date(arrivalWindowStart.getTime() + 5 * 60 * 1000);

  const hoursRows = await tx.cafeOperatingHours.findMany({
    where: { cafeId },
  });
  if (hoursRows.length > 0) {
    const startLocal = getLocalDayAndMinutes(timezone, arrivalWindowStart);
    const endLocal = getLocalDayAndMinutes(timezone, arrivalWindowEnd);
    const dayRow = hoursRows.find((r) => r.dayOfWeek === startLocal.dayOfWeek);
    const prevDow = (startLocal.dayOfWeek + 6) % 7;
    const prevDayRow = hoursRows.find((r) => r.dayOfWeek === prevDow);

    const fitsOwnDay = (() => {
      if (!dayRow || dayRow.isClosed) return false;
      const openMin = timeDateToMinutes(dayRow.openTimeLocal);
      const closeMin = timeDateToMinutes(dayRow.closeTimeLocal);
      if (openMin === null || closeMin === null) return false;
      if (closeMin > openMin) {
        return (
          startLocal.dayOfWeek === endLocal.dayOfWeek &&
          startLocal.minutes >= openMin &&
          endLocal.minutes <= closeMin
        );
      }
      // Overnight shift starting today (e.g. 18:00 -> 02:00 next day)
      if (startLocal.minutes < openMin) return false;
      const sameDayAfterOpen = endLocal.dayOfWeek === startLocal.dayOfWeek && endLocal.minutes >= openMin;
      const nextDayBeforeClose =
        endLocal.dayOfWeek === (startLocal.dayOfWeek + 1) % 7 && endLocal.minutes <= closeMin;
      return sameDayAfterOpen || nextDayBeforeClose;
    })();

    // Overnight spillover from previous day applies EVEN when today is marked CLOSED!
    const fitsPrevOvernight = (() => {
      if (!prevDayRow || prevDayRow.isClosed) return false;
      const prevOpen = timeDateToMinutes(prevDayRow.openTimeLocal);
      const prevClose = timeDateToMinutes(prevDayRow.closeTimeLocal);
      if (prevOpen === null || prevClose === null || prevClose > prevOpen) return false;
      return (
        startLocal.dayOfWeek === endLocal.dayOfWeek &&
        startLocal.minutes < prevClose &&
        endLocal.minutes <= prevClose
      );
    })();

    if (!fitsOwnDay && !fitsPrevOvernight) {
      throw new AppError(
        400,
        'OUTSIDE_OPERATING_HOURS',
        'Selected arrival window is outside the cafe opening hours.',
      );
    }
  }

  return { arrivalWindowStart, arrivalWindowEnd };
}

type PublicOrderRow = Prisma.OrderGetPayload<{ include: typeof PUBLIC_ORDER_INCLUDE }>;
type StaffOrderRow = Prisma.OrderGetPayload<{ include: typeof STAFF_ORDER_INCLUDE }>;

/**
 * Public / customer-facing serializer: STRICTLY omits customer phone,
 * deliveryAddress, and deliveryLandmark.
 */
function serializePublicOrder(
  order: PublicOrderRow,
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
    items: order.items.map((it) => {
      const activeQuantity = Math.max(0, it.quantity - it.removedQuantity);
      return {
        id: it.id,
        name: it.itemNameSnapshot,
        unitPricePaise: it.unitPricePaiseSnapshot,
        quantity: activeQuantity,
        originalQuantity: it.quantity,
        removedQuantity: it.removedQuantity,
        activeQuantity,
        isCancelled: activeQuantity === 0,
        modifiersTotalPaise: it.modifiersTotalPaise,
        taxRateBps: it.taxRateBpsSnapshot,
        cgstPaise: it.cgstPaiseSnapshot,
        sgstPaise: it.sgstPaiseSnapshot,
        lineTotalPaise: it.lineTotalPaise,
        itemNote: it.itemNote,
        modifiers: it.modifiers.map((m) => ({
          groupName: m.groupNameSnapshot,
          optionName: m.optionNameSnapshot,
          priceDeltaPaise: m.priceDeltaPaiseSnapshot,
        })),
      };
    }),
    ...(order.preArrivalDetail
      ? {
          preArrival: {
            arrivalWindowStart: order.preArrivalDetail.arrivalWindowStart.toISOString(),
            arrivalWindowEnd: order.preArrivalDetail.arrivalWindowEnd.toISOString(),
            scheduledPrepAt: order.preArrivalDetail.scheduledPrepAt.toISOString(),
            isApproaching: order.preArrivalDetail.isApproaching,
            customerArrivedAt: order.preArrivalDetail.customerArrivedAt?.toISOString() ?? null,
          },
        }
      : {}),
    ...(extra?.trackingToken ? { trackingToken: extra.trackingToken } : {}),
    ...(extra?.replayed !== undefined ? { replayed: extra.replayed } : {}),
  };
}

/**
 * Staff-facing operational serializer: includes tableLabel, deliveryAddress,
 * deliveryLandmark, customerName, customerNote, and customerPhone (ONLY when
 * caller holds `customers.phone.read`, per BR-11!).
 */
function serializeStaffOrder(order: StaffOrderRow, includeCustomerPhone: boolean) {
  const paidPaise = order.payments
    .filter((p) => p.status === 'PAID')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const waivedPaise = order.payments
    .filter((p) => p.status === 'WAIVED')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const remainingPaise = Math.max(0, order.totalPaise - paidPaise - waivedPaise);

  return {
    ...serializePublicOrder(order),
    tableSessionId: order.tableSessionId,
    paidPaise,
    waivedPaise,
    remainingPaise,
    payments: order.payments.map((p) => ({
      method: p.method,
      status: p.status,
      amountPaise: p.amountPaise,
    })),
    tableLabel: order.table?.tableLabel ?? null,
    deliveryAddress: order.deliveryAddress,
    deliveryLandmark: order.deliveryLandmark,
    customerName: order.customer?.displayName ?? null,
    customerPhone: includeCustomerPhone ? (order.customer?.phoneNormalized ?? null) : null,
    customerNote: order.customerNote,
    items: order.items.map((it) => {
      const activeQuantity = Math.max(0, it.quantity - it.removedQuantity);
      return {
        id: it.id,
        name: it.itemNameSnapshot,
        unitPricePaise: it.unitPricePaiseSnapshot,
        quantity: activeQuantity,
        originalQuantity: it.quantity,
        removedQuantity: it.removedQuantity,
        activeQuantity,
        isCancelled: activeQuantity === 0,
        kotPrintedAt: it.kotPrintedAt?.toISOString() ?? null,
        modifiersTotalPaise: it.modifiersTotalPaise,
        taxRateBps: it.taxRateBpsSnapshot,
        cgstPaise: it.cgstPaiseSnapshot,
        sgstPaise: it.sgstPaiseSnapshot,
        lineTotalPaise: it.lineTotalPaise,
        itemNote: it.itemNote,
        modifiers: it.modifiers.map((m) => ({
          groupName: m.groupNameSnapshot,
          optionName: m.optionNameSnapshot,
          priceDeltaPaise: m.priceDeltaPaiseSnapshot,
        })),
      };
    }),
    ...(order.preArrivalDetail
      ? {
          preArrival: {
            arrivalWindowStart: order.preArrivalDetail.arrivalWindowStart.toISOString(),
            arrivalWindowEnd: order.preArrivalDetail.arrivalWindowEnd.toISOString(),
            scheduledPrepAt: order.preArrivalDetail.scheduledPrepAt.toISOString(),
            isApproaching: order.preArrivalDetail.isApproaching,
            approxDistanceMeters: order.preArrivalDetail.approxDistanceMeters,
            lastLocationPingAt: order.preArrivalDetail.lastLocationPingAt?.toISOString() ?? null,
            customerArrivedAt: order.preArrivalDetail.customerArrivedAt?.toISOString() ?? null,
          },
        }
      : {}),
  };
}

export interface PlacePublicOrderInput {
  cafeSlug: string;
  idempotencyKey: string;
  trackingTokenSecret: string;
  channel: 'TAKEAWAY' | 'TABLE_QR' | 'PRE_ARRIVAL' | 'DELIVERY';
  items: OrderItemRequestInput[];
  menuVersionId?: string | undefined;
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

  if (customerAuth.cafeId !== cafe.id) {
    throw new AppError(403, 'CAFE_ACCESS_DENIED', 'Your session is not valid for this cafe.');
  }

  const requestHash = computeCanonicalOrderRequestHash({
    customerId: customerAuth.customerId,
    channel: input.channel,
    tableQrToken: input.tableQrToken,
    arrivalWindowStart: input.arrivalWindowStart,
    deliveryAddress: input.deliveryAddress,
    deliveryLandmark: input.deliveryLandmark,
    customerNote: input.customerNote,
    items: input.items,
  });
  const derivedTrackingToken = deriveTrackingToken(
    input.trackingTokenSecret,
    cafe.id,
    input.idempotencyKey,
  );
  const derivedTrackingTokenHash = hashToken(derivedTrackingToken);

  const handleReplay = (existing: PublicOrderRow) => {
    if (
      existing.customerId !== customerAuth.customerId ||
      (existing.idempotencyRequestHash !== null && existing.idempotencyRequestHash !== requestHash)
    ) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This Idempotency-Key was already used for a different order.',
      );
    }
    const tokenMatches = existing.trackingTokenHash === derivedTrackingTokenHash;
    return {
      statusCode: 200 as const,
      data: serializePublicOrder(existing, {
        replayed: true,
        ...(tokenMatches ? { trackingToken: derivedTrackingToken } : {}),
      }),
    };
  };

  const existingReplay = await prisma.order.findUnique({
    where: { cafeId_idempotencyKey: { cafeId: cafe.id, idempotencyKey: input.idempotencyKey } },
    include: PUBLIC_ORDER_INCLUDE,
  });
  if (existingReplay) {
    return handleReplay(existingReplay);
  }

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

      const now = new Date();
      let tableId: string | null = null;
      let tableSessionId: string | null = null;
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

      // Authoritative published menu version (never trust live draft edits!)
      const latestMenu = await tx.menuVersion.findFirst({
        where: { cafeId: cafe.id, isPublished: true },
        orderBy: { versionNumber: 'desc' },
      });
      if (!latestMenu) {
        throw new AppError(422, 'MENU_NOT_PUBLISHED', 'This cafe has not published its menu yet.');
      }

      const latestMenuMap = await buildMenuMapFromSnapshot(tx, cafe.id, latestMenu.snapshotJson);
      const pricing = computeOrderPricing({
        requests: input.items,
        menuMap: latestMenuMap,
        taxEnabled: settings.taxEnabled,
        taxPricingMode: settings.taxPricingMode,
        defaultGstBps: settings.defaultGstBps,
        deliveryFeePaise: input.channel === 'DELIVERY' ? settings.deliveryFeePaise : 0,
      });

      // If client supplied an outdated menuVersionId, compare prices & return 409 MENU_CHANGED if they differ!
      if (input.menuVersionId && input.menuVersionId !== latestMenu.id) {
        const clientVersion = await tx.menuVersion.findFirst({
          where: { cafeId: cafe.id, id: input.menuVersionId },
        });
        let priceDrifted = true;
        if (clientVersion) {
          try {
            const clientMenuMap = await buildMenuMapFromSnapshot(
              tx,
              cafe.id,
              clientVersion.snapshotJson,
            );
            const clientPricing = computeOrderPricing({
              requests: input.items,
              menuMap: clientMenuMap,
              taxEnabled: settings.taxEnabled,
              taxPricingMode: settings.taxPricingMode,
              defaultGstBps: settings.defaultGstBps,
              deliveryFeePaise: input.channel === 'DELIVERY' ? settings.deliveryFeePaise : 0,
            });
            priceDrifted =
              clientPricing.totalPaise !== pricing.totalPaise ||
              clientPricing.taxTotalPaise !== pricing.taxTotalPaise;
          } catch {
            priceDrifted = true;
          }
        }
        if (priceDrifted) {
          throw new AppError(
            409,
            'MENU_CHANGED',
            'Menu prices have changed. Please review your cart and try again.',
            {
              latestMenuVersionId: latestMenu.id,
              latestVersionNumber: latestMenu.versionNumber,
            },
          );
        }
      }

      // Pre-arrival 5-minute window validation (not past, <= 24h ahead, within opening hours)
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
        const win = await validateArrivalWindow(
          tx,
          cafe.id,
          cafe.timezone,
          input.arrivalWindowStart,
          now,
        );
        arrivalWindowStart = win.arrivalWindowStart;
        arrivalWindowEnd = win.arrivalWindowEnd;
        scheduledPrepAt = new Date(
          arrivalWindowStart.getTime() -
            (pricing.maxPrepTimeMin + settings.prearrivalPrepBufferMin) * 60 * 1000,
        );
      }

      const priorCompletedCount = await tx.order.count({
        where: {
          cafeId: cafe.id,
          customerId: customerAuth.customerId,
          orderStatus: 'COMPLETED',
        },
      });
      const isFirstTimeOrder = priorCompletedCount === 0;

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
          menuVersionId: latestMenu.id,
          idempotencyKey: input.idempotencyKey,
          idempotencyRequestHash: requestHash,
          trackingTokenHash: derivedTrackingTokenHash,
          subtotalPaise: pricing.subtotalPaise,
          taxTotalPaise: pricing.taxTotalPaise,
          deliveryFeePaise: pricing.deliveryFeePaise,
          totalPaise: pricing.totalPaise,
          taxPricingModeSnapshot: pricing.taxPricingModeSnapshot,
          isSuspiciousFlagged,
          isFirstTimeOrder,
          deliveryAddress:
            input.channel === 'DELIVERY' ? input.deliveryAddress?.trim() ?? null : null,
          deliveryLandmark:
            input.channel === 'DELIVERY' ? input.deliveryLandmark?.trim() ?? null : null,
          customerNote: input.customerNote?.trim() || null,
          ackDeadlineAt,
          promisedReadyAt: arrivalWindowEnd,
        },
        select: { id: true },
      });

      await insertOrderItems(tx, cafe.id, orderBase.id, pricing.items);

      if (arrivalWindowStart && arrivalWindowEnd && scheduledPrepAt) {
        await tx.preArrivalDetail.create({
          data: {
            orderId: orderBase.id,
            cafeId: cafe.id,
            arrivalWindowStart,
            arrivalWindowEnd,
            scheduledPrepAt,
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

      return tx.order.findUniqueOrThrow({
        where: { id: orderBase.id },
        include: PUBLIC_ORDER_INCLUDE,
      });
    });

    return {
      statusCode: 201 as const,
      data: serializePublicOrder(created, { trackingToken: derivedTrackingToken }),
    };
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const winner = await prisma.order.findUnique({
        where: { cafeId_idempotencyKey: { cafeId: cafe.id, idempotencyKey: input.idempotencyKey } },
        include: PUBLIC_ORDER_INCLUDE,
      });
      if (winner) {
        return handleReplay(winner);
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

function computeCanonicalCounterOrderHash(input: {
  createdByUserId: string;
  deviceId?: string | undefined;
  customerPhoneNormalized?: string | undefined;
  customerName?: string | undefined;
  customerNote?: string | undefined;
  items: OrderItemRequestInput[];
}): string {
  const canonicalItems = [...input.items]
    .map((it) => ({
      menuItemId: it.menuItemId,
      quantity: it.quantity,
      modifierOptionIds: [...new Set(it.modifierOptionIds)].sort(),
      itemNote: it.itemNote?.trim() || '',
    }))
    .sort((a, b) =>
      `${a.menuItemId}:${a.modifierOptionIds.join(',')}:${a.itemNote}`.localeCompare(
        `${b.menuItemId}:${b.modifierOptionIds.join(',')}:${b.itemNote}`,
      ),
    );
  return hashToken(
    JSON.stringify({
      createdByUserId: input.createdByUserId,
      deviceId: input.deviceId ?? '',
      customerPhone: input.customerPhoneNormalized ?? '',
      customerName: input.customerName?.trim() ?? '',
      customerNote: input.customerNote?.trim() ?? '',
      items: canonicalItems,
    }),
  );
}

export async function createCounterOrder(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
  input: CreateCounterOrderInput,
) {
  const normalizedPhone = input.customerPhone ? normalizePhone(input.customerPhone) : undefined;
  const requestHash = computeCanonicalCounterOrderHash({
    createdByUserId: auth.userId,
    deviceId: input.deviceId,
    customerPhoneNormalized: normalizedPhone,
    customerName: input.customerName,
    customerNote: input.customerNote,
    items: input.items,
  });

  const handleReplay = (existing: StaffOrderRow) => {
    if (
      existing.idempotencyRequestHash !== null &&
      existing.idempotencyRequestHash !== requestHash
    ) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This Idempotency-Key was already used for a different counter order.',
      );
    }
    return {
      statusCode: 200 as const,
      data: { ...serializeStaffOrder(existing, includeCustomerPhone), replayed: true },
    };
  };

  const existingReplay = await prisma.order.findUnique({
    where: {
      cafeId_idempotencyKey: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
    },
    include: STAFF_ORDER_INCLUDE,
  });
  if (existingReplay) {
    return handleReplay(existingReplay);
  }

  try {
    const order = await prisma.$transaction(async (tx) => {
      const cafe = await tx.cafe.findUniqueOrThrow({
        where: { id: auth.activeCafeId },
        select: { id: true, timezone: true },
      });
      const settings = await ensureCafeSettings(tx, cafe.id);
      const now = new Date();

      let customerId: string | null = null;
      if (normalizedPhone) {
        const phoneNormalized = normalizedPhone;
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

      const device = await resolvePhysicalStaffDevice(tx, cafe.id, input.deviceId);
      const deviceId = device.id;
      const deviceCode = device.deviceCode;

      const latestMenu = await tx.menuVersion.findFirst({
        where: { cafeId: cafe.id, isPublished: true },
        orderBy: { versionNumber: 'desc' },
      });
      if (!latestMenu) {
        throw new AppError(422, 'MENU_NOT_PUBLISHED', 'This cafe has not published its menu yet.');
      }

      const menuMap = await buildMenuMapFromSnapshot(tx, cafe.id, latestMenu.snapshotJson);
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
          orderStatus: 'PREPARING',
          paymentStatus: 'UNPAID',
          customerId,
          originDeviceId: deviceId,
          menuVersionId: latestMenu.id,
          idempotencyKey: input.idempotencyKey,
          idempotencyRequestHash: requestHash,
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
        include: STAFF_ORDER_INCLUDE,
      });
    });

    return {
      statusCode: 201 as const,
      data: serializeStaffOrder(order, includeCustomerPhone),
    };
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const winner = await prisma.order.findUnique({
        where: {
          cafeId_idempotencyKey: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
        },
        include: STAFF_ORDER_INCLUDE,
      });
      if (winner) {
        return handleReplay(winner);
      }
    }
    throw err;
  }
}

export async function listCustomerOrders(prisma: PrismaClient, auth: CustomerAuthContext) {
  const orders = await prisma.order.findMany({
    where: { cafeId: auth.cafeId, customerId: auth.customerId },
    include: PUBLIC_ORDER_INCLUDE,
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
    include: PUBLIC_ORDER_INCLUDE,
  });
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found.');
  }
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
      select: { id: true, cafeId: true, customerId: true },
    });
    if (!order || order.cafeId !== customerAuth.cafeId || order.customerId !== customerAuth.customerId) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found.');
    }

    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
    const locked = await tx.order.findUniqueOrThrow({ where: { id: order.id } });

    if (!isCustomerCancellable(locked.orderStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Order cannot be cancelled by customer once in ${locked.orderStatus}.`,
      );
    }
    await assertOrderNotInvoiced(tx, locked.cafeId, locked.id, locked.tableSessionId);

    const nextPaymentStatus =
      locked.tableSessionId === null
        ? await resolveVoidedOrderPaymentStatus(tx, locked.cafeId, locked.id, locked.paymentStatus)
        : locked.paymentStatus === 'UNPAID'
          ? 'VOIDED'
          : locked.paymentStatus;

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: 'CANCELLED',
        paymentStatus: nextPaymentStatus,
        cancelRejectReason: 'CUSTOMER_CANCELLED',
        cancelRejectNote: note?.trim() || null,
      },
      include: PUBLIC_ORDER_INCLUDE,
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

    if (locked.tableSessionId) {
      await reconcileTableSessionAfterOrderVoid(tx, locked.cafeId, locked.tableSessionId, {
        reason: note?.trim() || 'CUSTOMER_CANCELLED',
      });
    }

    return serializePublicOrder(updated);
  });
}

export async function listStaffOrders(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
  statusFilter?: OrderStatus,
) {
  const orders = await prisma.order.findMany({
    where: {
      cafeId: auth.activeCafeId,
      ...(statusFilter ? { orderStatus: statusFilter } : {}),
    },
    include: STAFF_ORDER_INCLUDE,
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  return orders.map((o) => serializeStaffOrder(o, includeCustomerPhone));
}

export async function getStaffOrderById(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
  orderId: string,
) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, cafeId: auth.activeCafeId },
    include: STAFF_ORDER_INCLUDE,
  });
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found.');
  }
  return serializeStaffOrder(order, includeCustomerPhone);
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
  includeCustomerPhone: boolean,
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
      include: STAFF_ORDER_INCLUDE,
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

    return serializeStaffOrder(updated, includeCustomerPhone);
  });
}

export async function acceptOrder(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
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
      include: STAFF_ORDER_INCLUDE,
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

    return serializeStaffOrder(updated, includeCustomerPhone);
  });
}

export async function rejectOrder(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
  orderId: string,
  reason: CancelRejectReason,
  note?: string,
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    assertTransitionAllowed(locked.orderStatus, 'REJECTED', locked.channel);
    await assertOrderNotInvoiced(tx, locked.cafeId, locked.id, locked.tableSessionId);

    const nextPaymentStatus =
      locked.tableSessionId === null
        ? await resolveVoidedOrderPaymentStatus(tx, locked.cafeId, locked.id, locked.paymentStatus)
        : locked.paymentStatus === 'UNPAID'
          ? 'VOIDED'
          : locked.paymentStatus;

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: 'REJECTED',
        paymentStatus: nextPaymentStatus,
        cancelRejectReason: reason,
        cancelRejectNote: note?.trim() || null,
      },
      include: STAFF_ORDER_INCLUDE,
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

    if (locked.tableSessionId) {
      await reconcileTableSessionAfterOrderVoid(tx, locked.cafeId, locked.tableSessionId, {
        userId: auth.userId,
        role: auth.role,
        reason: note?.trim() || reason,
      });
    }

    return serializeStaffOrder(updated, includeCustomerPhone);
  });
}

export async function transitionOrderByStaff(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
  orderId: string,
  toStatus: 'PREPARING' | 'READY' | 'OUT_FOR_DELIVERY' | 'COMPLETED',
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    assertTransitionAllowed(locked.orderStatus, toStatus, locked.channel);
    const now = new Date();

    if (locked.preArrivalDetail && (toStatus === 'READY' || toStatus === 'COMPLETED')) {
      await tx.preArrivalDetail.update({
        where: { orderId: locked.id },
        data: { isApproaching: false, approxDistanceMeters: null, lastLocationPingAt: null },
      });
    }

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: toStatus,
        ...(toStatus === 'PREPARING' ? { preparingStartedAt: now } : {}),
        ...(toStatus === 'READY' ? { readyAt: now } : {}),
        ...(toStatus === 'COMPLETED' ? { completedAt: now } : {}),
      },
      include: STAFF_ORDER_INCLUDE,
    });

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

    return serializeStaffOrder(updated, includeCustomerPhone);
  });
}

export async function cancelOrderByStaff(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
  orderId: string,
  reason: CancelRejectReason,
  note: string,
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    assertTransitionAllowed(locked.orderStatus, 'CANCELLED', locked.channel);
    await assertOrderNotInvoiced(tx, locked.cafeId, locked.id, locked.tableSessionId);

    if (locked.preArrivalDetail) {
      await tx.preArrivalDetail.update({
        where: { orderId: locked.id },
        data: { isApproaching: false, approxDistanceMeters: null, lastLocationPingAt: null },
      });
    }

    const nextPaymentStatus =
      locked.tableSessionId === null
        ? await resolveVoidedOrderPaymentStatus(tx, locked.cafeId, locked.id, locked.paymentStatus)
        : locked.paymentStatus === 'UNPAID'
          ? 'VOIDED'
          : locked.paymentStatus;

    const updated = await tx.order.update({
      where: { id: locked.id },
      data: {
        orderStatus: 'CANCELLED',
        paymentStatus: nextPaymentStatus,
        cancelRejectReason: reason,
        cancelRejectNote: note.trim(),
      },
      include: STAFF_ORDER_INCLUDE,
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

    if (locked.tableSessionId) {
      await reconcileTableSessionAfterOrderVoid(tx, locked.cafeId, locked.tableSessionId, {
        userId: auth.userId,
        role: auth.role,
        reason: note.trim(),
      });
    }

    return serializeStaffOrder(updated, includeCustomerPhone);
  });
}

export interface CreateStaffTableOrderInput {
  tableId: string;
  idempotencyKey: string;
  items: OrderItemRequestInput[];
  deviceId?: string | undefined;
  customerNote?: string | undefined;
}

/**
 * Staff opens a table or adds a new round of items to its running table session.
 * If the previous session on that table was already invoiced, getOrOpenTableSession
 * replaces it with NEW_SESSION_REPLACED so the new round starts cleanly.
 * Resets billPrintedAt so a previously printed pre-bill is never left stale.
 */
export async function createStaffTableOrder(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
  input: CreateStaffTableOrderInput,
) {
  const requestHash = computeCanonicalCounterOrderHash({
    createdByUserId: auth.userId,
    deviceId: input.deviceId,
    customerName: `TABLE:${input.tableId}`,
    customerNote: input.customerNote,
    items: input.items,
  });

  const handleReplay = (existing: StaffOrderRow) => {
    if (
      existing.idempotencyRequestHash !== null &&
      existing.idempotencyRequestHash !== requestHash
    ) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This Idempotency-Key was already used for a different table order.',
      );
    }
    return {
      statusCode: 200 as const,
      data: { ...serializeStaffOrder(existing, includeCustomerPhone), replayed: true },
    };
  };

  const existingReplay = await prisma.order.findUnique({
    where: {
      cafeId_idempotencyKey: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
    },
    include: STAFF_ORDER_INCLUDE,
  });
  if (existingReplay) {
    return handleReplay(existingReplay);
  }

  try {
    const order = await prisma.$transaction(async (tx) => {
      const cafe = await tx.cafe.findUniqueOrThrow({
        where: { id: auth.activeCafeId },
        select: { id: true, timezone: true },
      });
      const table = await tx.cafeTable.findFirst({
        where: { id: input.tableId, cafeId: cafe.id, isActive: true },
        select: { id: true, tableLabel: true },
      });
      if (!table) {
        throw new AppError(404, 'NOT_FOUND', 'Active table not found in this cafe.');
      }

      const settings = await ensureCafeSettings(tx, cafe.id);
      const now = new Date();
      const session = await getOrOpenTableSession(tx, cafe.id, table.id, now);
      // Clear billPrintedAt because adding new items changes the running bill.
      if (session.billPrintedAt !== null) {
        await tx.tableSession.update({
          where: { id: session.id },
          data: { billPrintedAt: null, lastActivityAt: now },
        });
      }

      const device = await resolvePhysicalStaffDevice(tx, cafe.id, input.deviceId);
      const deviceId = device.id;
      const deviceCode = device.deviceCode;

      const latestMenu = await tx.menuVersion.findFirst({
        where: { cafeId: cafe.id, isPublished: true },
        orderBy: { versionNumber: 'desc' },
      });
      if (!latestMenu) {
        throw new AppError(422, 'MENU_NOT_PUBLISHED', 'This cafe has not published its menu yet.');
      }

      const menuMap = await buildMenuMapFromSnapshot(tx, cafe.id, latestMenu.snapshotJson);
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
          channel: 'DINE_IN',
          orderStatus: 'PREPARING',
          paymentStatus: 'UNPAID',
          tableId: table.id,
          tableSessionId: session.id,
          originDeviceId: deviceId,
          menuVersionId: latestMenu.id,
          idempotencyKey: input.idempotencyKey,
          idempotencyRequestHash: requestHash,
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
          reason: `TABLE_ROUND: ${table.tableLabel}`,
        },
      });

      return tx.order.findUniqueOrThrow({
        where: { id: createdBase.id },
        include: STAFF_ORDER_INCLUDE,
      });
    });

    return {
      statusCode: 201 as const,
      data: serializeStaffOrder(order, includeCustomerPhone),
    };
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const winner = await prisma.order.findUnique({
        where: {
          cafeId_idempotencyKey: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
        },
        include: STAFF_ORDER_INCLUDE,
      });
      if (winner) {
        return handleReplay(winner);
      }
    }
    throw err;
  }
}

/**
 * Reduces or removes quantity from an already-sent order item BEFORE an invoice is issued.
 * Preserves the original row/quantity for audit immutability by incrementing removedQuantity.
 * Recomputes line/order subtotal, discount, tax & total strictly using activeQty = quantity - removedQuantity.
 * Emits audit_logs (order.item_adjusted) and order_status_events (ITEM_ADJUSTED) so kitchen SSE notifies live.
 */
export async function adjustOrderItem(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
  orderId: string,
  orderItemId: string,
  input: { reduceByQuantity: number; reason: string },
) {
  return prisma.$transaction(async (tx) => {
    const locked = await lockStaffOrder(tx, auth.activeCafeId, orderId);
    const order = await tx.order.findUniqueOrThrow({
      where: { id: locked.id },
      include: { items: true },
    });

    if (isTerminalVoidOrderStatus(order.orderStatus) || order.orderStatus === 'COMPLETED') {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot adjust items on an order in status ${order.orderStatus}.`,
      );
    }

    await assertOrderNotInvoiced(tx, auth.activeCafeId, order.id, order.tableSessionId);

    const targetItem = order.items.find((i) => i.id === orderItemId);
    if (!targetItem) {
      throw new AppError(404, 'NOT_FOUND', 'Order item not found.');
    }

    const activeBefore = Math.max(0, targetItem.quantity - targetItem.removedQuantity);
    if (!Number.isInteger(input.reduceByQuantity) || input.reduceByQuantity < 1) {
      throw new AppError(400, 'VALIDATION_ERROR', 'reduceByQuantity must be a positive integer.');
    }
    if (input.reduceByQuantity > activeBefore) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `Cannot remove ${input.reduceByQuantity}; only ${activeBefore} active remaining.`,
      );
    }

    const nextRemovedQty = targetItem.removedQuantity + input.reduceByQuantity;
    await tx.orderItem.update({
      where: { id: targetItem.id },
      data: { removedQuantity: nextRemovedQty },
    });

    const updatedLines = order.items.map((it) => {
      const rem = it.id === targetItem.id ? nextRemovedQty : it.removedQuantity;
      const activeQty = Math.max(0, it.quantity - rem);
      return {
        id: it.id,
        unitPricePaiseSnapshot: it.unitPricePaiseSnapshot,
        modifiersTotalPaise: it.modifiersTotalPaise,
        quantity: activeQty,
        taxRateBpsSnapshot: it.taxRateBpsSnapshot,
      };
    });

    const newSubtotalPaise = updatedLines.reduce(
      (sum, l) => sum + (l.unitPricePaiseSnapshot + l.modifiersTotalPaise) * l.quantity,
      0,
    );
    const totalActiveQty = updatedLines.reduce((sum, l) => sum + l.quantity, 0);

    let nextDiscountType = order.discountType;
    let nextDiscountValue = order.discountValue ?? 0;
    if (totalActiveQty === 0 || newSubtotalPaise === 0) {
      nextDiscountType = null;
      nextDiscountValue = 0;
    } else if (nextDiscountType === 'FLAT_PAISE' && nextDiscountValue > newSubtotalPaise) {
      nextDiscountValue = newSubtotalPaise;
    }

    const calc = allocateDiscountAcrossLines({
      lines: updatedLines,
      deliveryFeePaise: totalActiveQty === 0 ? 0 : order.deliveryFeePaise,
      taxPricingMode: order.taxPricingModeSnapshot,
      discountType: nextDiscountType,
      discountValue: nextDiscountValue,
    });

    for (const line of calc.lines) {
      await tx.orderItem.update({
        where: { id: line.id },
        data: {
          lineDiscountPaise: line.lineDiscountPaise,
          cgstPaiseSnapshot: line.cgstPaiseSnapshot,
          sgstPaiseSnapshot: line.sgstPaiseSnapshot,
          lineTotalPaise: line.lineTotalPaise,
        },
      });
    }

    const nextOrderStatus: OrderStatus = totalActiveQty === 0 ? 'CANCELLED' : order.orderStatus;
    let nextPaymentStatus = order.paymentStatus;

    if (!order.tableSessionId) {
      const payments = await tx.payment.findMany({
        where: { cafeId: auth.activeCafeId, orderId: order.id },
        include: { refunds: true },
      });
      const refundedSumPaise = payments.reduce(
        (sum, p) => sum + p.refunds.reduce((rs, r) => rs + r.amountPaise, 0),
        0,
      );
      const paidSumPaise = payments
        .filter((p) => p.status === 'PAID')
        .reduce((sum, p) => sum + p.amountPaise, 0);

      nextPaymentStatus =
        paidSumPaise > calc.totalPaise && paidSumPaise > refundedSumPaise
          ? 'REFUND_PENDING'
          : derivePaymentStatus({
              targetTotalPaise: calc.totalPaise,
              isTerminalVoid: isTerminalVoidOrderStatus(nextOrderStatus),
              payments,
              refundedSumPaise,
            });
    }

    await tx.order.update({
      where: { id: order.id },
      data: {
        orderStatus: nextOrderStatus,
        paymentStatus: nextPaymentStatus,
        subtotalPaise: newSubtotalPaise,
        discountType: nextDiscountType,
        discountValue: nextDiscountType ? nextDiscountValue : null,
        discountPaise: calc.discountPaise,
        taxTotalPaise: calc.taxTotalPaise,
        deliveryFeePaise: totalActiveQty === 0 ? 0 : order.deliveryFeePaise,
        totalPaise: calc.totalPaise,
        ...(nextOrderStatus === 'CANCELLED'
          ? { cancelRejectReason: 'OTHER' as const, cancelRejectNote: input.reason }
          : {}),
      },
    });

    if (order.tableSessionId) {
      await reconcileTableSessionAfterOrderVoid(tx, auth.activeCafeId, order.tableSessionId, {
        userId: auth.userId,
        role: auth.role,
        reason: input.reason,
      });
      // Invalidate any previously printed pre-bill because items/totals changed
      await tx.tableSession.update({
        where: { id: order.tableSessionId },
        data: { billPrintedAt: null },
      });
    }

    await tx.orderStatusEvent.create({
      data: {
        cafeId: auth.activeCafeId,
        orderId: order.id,
        fromStatus: order.orderStatus,
        toStatus: nextOrderStatus,
        actorType: 'staff',
        actorUserId: auth.userId,
        reason: `ITEM_ADJUSTED: -${input.reduceByQuantity}x ${targetItem.itemNameSnapshot} (${input.reason})`,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'order.item_adjusted',
      entityType: 'order',
      entityId: order.id,
      reason: input.reason,
      metadata: {
        orderItemId: targetItem.id,
        itemName: targetItem.itemNameSnapshot,
        reduceByQuantity: input.reduceByQuantity,
        before: {
          activeQuantity: activeBefore,
          removedQuantity: targetItem.removedQuantity,
          totalPaise: order.totalPaise,
          orderStatus: order.orderStatus,
        },
        after: {
          activeQuantity: activeBefore - input.reduceByQuantity,
          removedQuantity: nextRemovedQty,
          totalPaise: calc.totalPaise,
          orderStatus: nextOrderStatus,
        },
      },
    });

    const refreshed = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      include: STAFF_ORDER_INCLUDE,
    });
    return serializeStaffOrder(refreshed, includeCustomerPhone);
  });
}

export async function closeTableSessionById(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  sessionId: string,
) {
  return prisma.$transaction(async (tx) => {
    const session = await tx.tableSession.findFirst({
      where: { id: sessionId, cafeId: auth.activeCafeId },
    });
    if (!session) {
      throw new AppError(404, 'NOT_FOUND', 'Table session not found.');
    }
    if (session.closedAt !== null) {
      throw new AppError(409, 'TABLE_SESSION_CLOSED', 'Table session is already closed.');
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
      Array<{ id: string; cafe_id: string; payment_status: string; table_session_id: string | null }>
    >`
      SELECT id, cafe_id, payment_status, table_session_id
      FROM orders
      WHERE order_status = 'PENDING_ACK'
        AND ack_deadline_at IS NOT NULL
        AND ack_deadline_at <= ${now}
      ORDER BY ack_deadline_at ASC
      LIMIT 100
      FOR UPDATE SKIP LOCKED
    `;

    for (const row of due) {
      const nextPaymentStatus =
        row.table_session_id === null
          ? await resolveVoidedOrderPaymentStatus(
              tx,
              row.cafe_id,
              row.id,
              row.payment_status as Prisma.OrderGetPayload<{ select: { paymentStatus: true } }>['paymentStatus'],
            )
          : row.payment_status === 'UNPAID'
            ? 'VOIDED'
            : (row.payment_status as Prisma.OrderGetPayload<{ select: { paymentStatus: true } }>['paymentStatus']);

      await tx.order.update({
        where: { id: row.id },
        data: {
          orderStatus: 'EXPIRED',
          paymentStatus: nextPaymentStatus,
          cancelRejectReason: 'CAFE_DEVICE_NO_ACK',
        },
      });
      await tx.preArrivalDetail.updateMany({
        where: { orderId: row.id },
        data: { isApproaching: false, approxDistanceMeters: null, lastLocationPingAt: null },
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
      if (row.table_session_id) {
        await reconcileTableSessionAfterOrderVoid(tx, row.cafe_id, row.table_session_id, {
          reason: 'CAFE_DEVICE_NO_ACK',
        });
      }
    }
    return due.length;
  });
}

/**
 * Durable acceptance SLA expiry ticker: expires unaccepted PENDING_ACCEPTANCE orders
 * after the cafe's deliveryAcceptTimeoutSec (default 600s / 10 min) using FOR UPDATE SKIP LOCKED.
 */
export async function runUnacceptedOrderExpiry(
  prisma: PrismaClient,
  now = new Date(),
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const due = await tx.$queryRaw<
      Array<{ id: string; cafe_id: string; payment_status: string; table_session_id: string | null }>
    >`
      SELECT o.id, o.cafe_id, o.payment_status, o.table_session_id
      FROM orders o
      LEFT JOIN cafe_settings cs ON cs.cafe_id = o.cafe_id
      WHERE o.order_status = 'PENDING_ACCEPTANCE'
        AND COALESCE(o.confirmed_at, o.created_at) + make_interval(secs => COALESCE(cs.delivery_accept_timeout_sec, 600)) <= ${now}
      ORDER BY COALESCE(o.confirmed_at, o.created_at) ASC
      LIMIT 100
      FOR UPDATE OF o SKIP LOCKED
    `;

    for (const row of due) {
      const nextPaymentStatus =
        row.table_session_id === null
          ? await resolveVoidedOrderPaymentStatus(
              tx,
              row.cafe_id,
              row.id,
              row.payment_status as Prisma.OrderGetPayload<{ select: { paymentStatus: true } }>['paymentStatus'],
            )
          : row.payment_status === 'UNPAID'
            ? 'VOIDED'
            : (row.payment_status as Prisma.OrderGetPayload<{ select: { paymentStatus: true } }>['paymentStatus']);

      await tx.order.update({
        where: { id: row.id },
        data: {
          orderStatus: 'EXPIRED',
          paymentStatus: nextPaymentStatus,
          cancelRejectReason: 'ACCEPTANCE_TIMEOUT',
          cancelRejectNote: 'ACCEPTANCE_SLA_EXPIRED',
        },
      });
      await tx.preArrivalDetail.updateMany({
        where: { orderId: row.id },
        data: { isApproaching: false, approxDistanceMeters: null, lastLocationPingAt: null },
      });
      await tx.orderStatusEvent.create({
        data: {
          cafeId: row.cafe_id,
          orderId: row.id,
          fromStatus: 'PENDING_ACCEPTANCE',
          toStatus: 'EXPIRED',
          actorType: 'system',
          reason: 'ACCEPTANCE_TIMEOUT',
        },
      });
      if (row.table_session_id) {
        await reconcileTableSessionAfterOrderVoid(tx, row.cafe_id, row.table_session_id, {
          reason: 'ACCEPTANCE_TIMEOUT',
        });
      }
    }
    return due.length;
  });
}

/**
 * Durable pre-arrival auto-promote ticker: transitions NOT_YET orders whose
 * scheduled_prep_at <= now directly to PREPARING ("Make now") using FOR UPDATE SKIP LOCKED.
 */
export async function runPreArrivalAutoPromote(
  prisma: PrismaClient,
  now = new Date(),
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const due = await tx.$queryRaw<Array<{ id: string; cafe_id: string }>>`
      SELECT o.id, o.cafe_id
      FROM orders o
      INNER JOIN pre_arrival_details pad ON pad.order_id = o.id AND pad.cafe_id = o.cafe_id
      WHERE o.order_status = 'NOT_YET'
        AND pad.scheduled_prep_at <= ${now}
      ORDER BY pad.scheduled_prep_at ASC
      LIMIT 100
      FOR UPDATE OF o SKIP LOCKED
    `;

    for (const row of due) {
      await tx.order.update({
        where: { id: row.id },
        data: {
          orderStatus: 'PREPARING',
          preparingStartedAt: now,
        },
      });
      await tx.orderStatusEvent.create({
        data: {
          cafeId: row.cafe_id,
          orderId: row.id,
          fromStatus: 'NOT_YET',
          toStatus: 'PREPARING',
          actorType: 'system',
          reason: 'SCHEDULED_PREP_DUE',
        },
      });
    }
    return due.length;
  });
}

/**
 * Customer taps "I've arrived" (D-05 / D-08): stamps customer_arrived_at and
 * immediately promotes NOT_YET -> PREPARING ("Make now").
 */
export async function markCustomerArrived(
  prisma: PrismaClient,
  customerAuth: CustomerAuthContext,
  rawTrackingToken: string,
) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { trackingTokenHash: hashToken(rawTrackingToken) },
      select: { id: true, cafeId: true, customerId: true },
    });
    if (!order || order.cafeId !== customerAuth.cafeId || order.customerId !== customerAuth.customerId) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found.');
    }

    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
    const locked = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { preArrivalDetail: true },
    });

    if (!locked.preArrivalDetail) {
      throw new AppError(400, 'NOT_PRE_ARRIVAL_ORDER', 'Arrival confirmation applies only to pre-arrival orders.');
    }
    if (['EXPIRED', 'REJECTED', 'CANCELLED', 'COMPLETED'].includes(locked.orderStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot mark arrival for order in status ${locked.orderStatus}.`,
      );
    }

    const now = new Date();
    await tx.preArrivalDetail.update({
      where: { orderId: locked.id },
      data: { customerArrivedAt: locked.preArrivalDetail.customerArrivedAt ?? now },
    });

    if (locked.orderStatus === 'NOT_YET') {
      await tx.order.update({
        where: { id: locked.id },
        data: { orderStatus: 'PREPARING', preparingStartedAt: now },
      });
      await tx.orderStatusEvent.create({
        data: {
          cafeId: locked.cafeId,
          orderId: locked.id,
          fromStatus: 'NOT_YET',
          toStatus: 'PREPARING',
          actorType: 'customer',
          reason: 'CUSTOMER_ARRIVED',
        },
      });
    }

    const updated = await tx.order.findUniqueOrThrow({
      where: { id: locked.id },
      include: PUBLIC_ORDER_INCLUDE,
    });
    return serializePublicOrder(updated);
  });
}

/**
 * Stage 1 display-only foreground location ping (D-05 / BR-17):
 * sets isApproaching = true and optional approxDistanceMeters for staff visibility.
 * NEVER modifies scheduledPrepAt. Cleared automatically on READY/COMPLETED/CANCELLED/EXPIRED.
 */
export async function recordApproachingPing(
  prisma: PrismaClient,
  customerAuth: CustomerAuthContext,
  rawTrackingToken: string,
  approxDistanceMeters?: number,
) {
  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { trackingTokenHash: hashToken(rawTrackingToken) },
      select: { id: true, cafeId: true, customerId: true },
    });
    if (!order || order.cafeId !== customerAuth.cafeId || order.customerId !== customerAuth.customerId) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found.');
    }

    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
    const locked = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { preArrivalDetail: true },
    });

    if (!locked.preArrivalDetail) {
      throw new AppError(400, 'NOT_PRE_ARRIVAL_ORDER', 'Approaching pings apply only to pre-arrival orders.');
    }
    if (['READY', 'OUT_FOR_DELIVERY', 'EXPIRED', 'REJECTED', 'CANCELLED', 'COMPLETED'].includes(locked.orderStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot send approaching ping for order in status ${locked.orderStatus}.`,
      );
    }

    const now = new Date();
    const updatedPad = await tx.preArrivalDetail.update({
      where: { orderId: locked.id },
      data: {
        liveLocationOptedIn: true,
        isApproaching: true,
        approxDistanceMeters: approxDistanceMeters ?? null,
        lastLocationPingAt: now,
        // Intentionally NEVER touches scheduledPrepAt!
      },
      select: {
        isApproaching: true,
        approxDistanceMeters: true,
        lastLocationPingAt: true,
        scheduledPrepAt: true,
      },
    });

    return {
      orderId: locked.id,
      isApproaching: updatedPad.isApproaching,
      scheduledPrepAt: updatedPad.scheduledPrepAt.toISOString(),
    };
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
