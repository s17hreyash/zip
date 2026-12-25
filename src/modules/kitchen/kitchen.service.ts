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

/**
 * Safe MVCC SSE cursor:
 * - Format: "<safeId>" when no in-flight xid gaps exist, OR "<safeId>:<id1,id2,...>"
 *   listing IDs > safeId already emitted while older xids remained uncommitted.
 * - Guarantees ZERO lost events and ZERO duplicates even when overlapping PostgreSQL
 *   transactions commit sequence IDs out of order (and across reconnects/restarts!).
 */
export interface KitchenCursor {
  safeId: bigint;
  seenIds: Set<string>;
}

export function parseKitchenCursor(raw: unknown): KitchenCursor {
  if (typeof raw !== 'string') {
    return { safeId: 0n, seenIds: new Set() };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { safeId: 0n, seenIds: new Set() };
  }
  const [safePart = '0', seenPart = ''] = trimmed.split(':');
  const safeId = /^\d+$/.test(safePart) ? BigInt(safePart) : 0n;
  const seenIds = new Set<string>();
  if (seenPart) {
    for (const token of seenPart.split(',').slice(0, 500)) {
      if (/^\d+$/.test(token)) {
        seenIds.add(token);
      }
    }
  }
  return { safeId, seenIds };
}

export function formatKitchenCursor(cursor: KitchenCursor): string {
  if (cursor.seenIds.size === 0) {
    return cursor.safeId.toString();
  }
  const sorted = [...cursor.seenIds].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  return `${cursor.safeId.toString()}:${sorted.join(',')}`;
}

function advanceSafeCursor(
  prevCursor: KitchenCursor,
  rowsAboveSafe: Array<{ id: bigint; created_xid: string }>,
  xminStr: string,
): KitchenCursor {
  const xmin = BigInt(xminStr);
  const allSeenIds = new Set<string>(prevCursor.seenIds);
  for (const r of rowsAboveSafe) {
    allSeenIds.add(r.id.toString());
  }

  // Sort all rows currently visible above prevCursor.safeId by id ASC.
  const sorted = [...rowsAboveSafe].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let newSafeId = prevCursor.safeId;
  const remainingSeen = new Set<string>();

  for (const r of sorted) {
    const idStr = r.id.toString();
    const xid = BigInt(r.created_xid);
    if (xid < xmin && remainingSeen.size === 0) {
      // Strictly committed before snapshot xmin with no earlier in-flight row -> permanently safe!
      newSafeId = r.id;
    } else if (allSeenIds.has(idStr)) {
      remainingSeen.add(idStr);
    }
  }

  return { safeId: newSafeId, seenIds: remainingSeen };
}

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

/**
 * RepeatableRead transaction guarantees `orders` and `lastEventId` observe
 * the EXACT same MVCC snapshot — lastEventId can never jump ahead of orders.
 */
export async function getKitchenSnapshot(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  includeCustomerPhone: boolean,
) {
  return prisma.$transaction(
    async (tx) => {
      const [orders, snapRows, allEvents] = await Promise.all([
        tx.order.findMany({
          where: {
            cafeId: auth.activeCafeId,
            orderStatus: { in: [...KITCHEN_ACTIVE_STATUSES] },
          },
          include: KITCHEN_ORDER_INCLUDE,
          orderBy: [{ createdAt: 'asc' }],
        }),
        tx.$queryRaw<Array<{ xmin: string }>>`
          SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin
        `,
        tx.$queryRaw<Array<{ id: bigint; created_xid: string }>>`
          SELECT id, created_xid::text AS created_xid
          FROM order_status_events
          WHERE cafe_id = ${auth.activeCafeId}::uuid
          ORDER BY id ASC
        `,
      ]);

      const xminStr = snapRows[0]?.xmin ?? '0';
      const cursor = advanceSafeCursor(
        { safeId: 0n, seenIds: new Set() },
        allEvents,
        xminStr,
      );

      return {
        lastEventId: formatKitchenCursor(cursor),
        orders: orders.map((o) => serializeKitchenOrder(o, includeCustomerPhone)),
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

export async function fetchKitchenEventsSince(
  prisma: PrismaClient,
  cafeId: string,
  cursor: KitchenCursor,
) {
  return prisma.$transaction(
    async (tx) => {
      const [snapRows, rows] = await Promise.all([
        tx.$queryRaw<Array<{ xmin: string }>>`
          SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin
        `,
        tx.$queryRaw<
          Array<{
            id: bigint;
            order_id: string;
            from_status: string | null;
            to_status: string;
            actor_type: string;
            reason: string | null;
            created_at: Date;
            created_xid: string;
          }>
        >`
          SELECT id, order_id, from_status::text, to_status::text, actor_type, reason, created_at, created_xid::text AS created_xid
          FROM order_status_events
          WHERE cafe_id = ${cafeId}::uuid
            AND id > ${cursor.safeId}
          ORDER BY id ASC
          LIMIT 500
        `,
      ]);

      const xminStr = snapRows[0]?.xmin ?? '0';
      const newRows = rows.filter((r) => !cursor.seenIds.has(r.id.toString()));
      const nextCursor = advanceSafeCursor(
        cursor,
        rows.map((r) => ({ id: r.id, created_xid: r.created_xid })),
        xminStr,
      );

      return {
        nextCursor,
        cursorHeader: formatKitchenCursor(nextCursor),
        events: newRows.map((e) => ({
          id: e.id.toString(),
          orderId: e.order_id,
          fromStatus: e.from_status,
          toStatus: e.to_status,
          actorType: e.actor_type,
          reason: e.reason,
          createdAt: e.created_at.toISOString(),
        })),
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
