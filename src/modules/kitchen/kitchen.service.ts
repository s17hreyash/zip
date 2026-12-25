import type { Prisma, PrismaClient } from '@prisma/client';
import { AppError, type StaffAuthContext } from '../../shared/types.js';

const KITCHEN_ACTIVE_STATUSES = [
  'PENDING_ACK',
  'PENDING_ACCEPTANCE',
  'NOT_YET',
  'PREPARING',
  'READY',
] as const;

const KITCHEN_ORDER_INCLUDE = {
  items: { include: { modifiers: true } },
  preArrivalDetail: true,
  table: { select: { tableLabel: true } },
  customer: { select: { displayName: true, phoneNormalized: true } },
} as const;

type KitchenOrderRow = Prisma.OrderGetPayload<{ include: typeof KITCHEN_ORDER_INCLUDE }>;

function serializeKitchenOrder(order: KitchenOrderRow, includeCustomerPhone: boolean) {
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
    isSuspiciousFlagged: order.isSuspiciousFlagged,
    isFirstTimeOrder: order.isFirstTimeOrder,
    tableLabel: order.table?.tableLabel ?? null,
    deliveryAddress: order.deliveryAddress,
    deliveryLandmark: order.deliveryLandmark,
    customerName: order.customer?.displayName ?? null,
    customerPhone: includeCustomerPhone ? (order.customer?.phoneNormalized ?? null) : null,
    customerNote: order.customerNote,
    confirmedAt: order.confirmedAt?.toISOString() ?? null,
    ackDeadlineAt: order.ackDeadlineAt?.toISOString() ?? null,
    promisedReadyAt: order.promisedReadyAt?.toISOString() ?? null,
    preparingStartedAt: order.preparingStartedAt?.toISOString() ?? null,
    readyAt: order.readyAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
    items: order.items.map((it) => ({
      id: it.id,
      name: it.itemNameSnapshot,
      quantity: it.quantity,
      itemNote: it.itemNote,
      modifiers: it.modifiers.map((m) => ({
        groupName: m.groupNameSnapshot,
        optionName: m.optionNameSnapshot,
      })),
    })),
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

export async function recordDeviceHeartbeat(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  deviceId: string,
  input: {
    lastMenuVersionSynced?: number | undefined;
    persistentStorageGranted?: boolean | undefined;
  },
) {
  return prisma.$transaction(async (tx) => {
    const device = await tx.device.findFirst({
      where: { id: deviceId, cafeId: auth.activeCafeId },
      select: { id: true, status: true },
    });
    if (!device) {
      throw new AppError(404, 'NOT_FOUND', 'Device not found.');
    }
    if (device.status !== 'ACTIVE') {
      throw new AppError(409, 'DEVICE_REVOKED', 'This device has been revoked.');
    }

    const now = new Date();
    const updatedDevice = await tx.device.update({
      where: { id: device.id },
      data: {
        lastHeartbeatAt: now,
        ...(input.lastMenuVersionSynced !== undefined
          ? { lastMenuVersionSynced: input.lastMenuVersionSynced }
          : {}),
        ...(input.persistentStorageGranted !== undefined
          ? { persistentStorageGranted: input.persistentStorageGranted }
          : {}),
      },
      select: { id: true, lastHeartbeatAt: true, lastMenuVersionSynced: true },
    });

    const cafe = await tx.cafe.findUniqueOrThrow({
      where: { id: auth.activeCafeId },
      select: { manualOfflineOverride: true },
    });

    const updatedCafe = await tx.cafe.update({
      where: { id: auth.activeCafeId },
      data: {
        lastDeviceHeartbeatAt: now,
        ...(cafe.manualOfflineOverride ? {} : { onlineStatus: 'ONLINE' }),
      },
      select: { onlineStatus: true, manualOfflineOverride: true, lastDeviceHeartbeatAt: true },
    });

    return {
      device: updatedDevice,
      cafeOnlineStatus: updatedCafe.onlineStatus,
      manualOfflineOverride: updatedCafe.manualOfflineOverride,
    };
  });
}

/**
 * Durable offline sweep: flips cafes whose last device heartbeat exceeds
 * offline_heartbeat_timeout_sec (default 60s) to OFFLINE so public ordering pauses (BR-19).
 */
export async function runCafeOfflineSweep(
  prisma: PrismaClient,
  now = new Date(),
): Promise<number> {
  const result = await prisma.$executeRaw`
    UPDATE cafes c
    SET online_status = 'OFFLINE',
        updated_at = ${now}
    FROM (
      SELECT c2.id
      FROM cafes c2
      LEFT JOIN cafe_settings cs ON cs.cafe_id = c2.id
      WHERE c2.online_status = 'ONLINE'
        AND c2.last_device_heartbeat_at IS NOT NULL
        AND c2.last_device_heartbeat_at + make_interval(secs => COALESCE(cs.offline_heartbeat_timeout_sec, 60)) <= ${now}
    ) stale
    WHERE c.id = stale.id
  `;
  return Number(result);
}

export async function getKitchenSnapshot(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
) {
  const [orders, lastEvent] = await Promise.all([
    prisma.order.findMany({
      where: {
        cafeId: auth.activeCafeId,
        orderStatus: { in: [...KITCHEN_ACTIVE_STATUSES] },
      },
      include: KITCHEN_ORDER_INCLUDE,
      orderBy: [{ createdAt: 'asc' }],
    }),
    prisma.orderStatusEvent.findFirst({
      where: { cafeId: auth.activeCafeId },
      orderBy: { id: 'desc' },
      select: { id: true },
    }),
  ]);

  return {
    lastEventId: lastEvent ? lastEvent.id.toString() : '0',
    orders: orders.map((o) => serializeKitchenOrder(o, includeCustomerPhone)),
  };
}

export async function fetchKitchenEventsSince(
  prisma: PrismaClient,
  cafeId: string,
  sinceEventId: bigint,
) {
  const events = await prisma.orderStatusEvent.findMany({
    where: {
      cafeId,
      id: { gt: sinceEventId },
    },
    orderBy: { id: 'asc' },
    take: 200,
    select: {
      id: true,
      orderId: true,
      fromStatus: true,
      toStatus: true,
      actorType: true,
      reason: true,
      createdAt: true,
    },
  });

  return events.map((e) => ({
    id: e.id.toString(),
    orderId: e.orderId,
    fromStatus: e.fromStatus,
    toStatus: e.toStatus,
    actorType: e.actorType,
    reason: e.reason,
    createdAt: e.createdAt.toISOString(),
  }));
}
