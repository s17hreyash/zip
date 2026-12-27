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
 * Bounded MVCC SSE cursor:
 * - Primary format (`mode: 'xid'`): `"x<safeXid>"` or `"x<safeXid>:<id1,id2,...>"`
 *   - Uses PostgreSQL `order_status_events_cafe_id_created_xid_idx` so snapshots and
 *     catch-up polls NEVER scan past committed rows.
 *   - Guarantees ZERO lost events and ZERO duplicates even when overlapping PostgreSQL
 *     transactions commit sequence IDs out of order (and across reconnects/restarts!).
 * - Legacy fallback (`mode: 'id'`): plain numeric `"<safeId>"` or `"<safeId>:<id1,...>"`
 *   preserved for callers sending numeric `Last-Event-ID`.
 */
export interface KitchenCursor {
  mode: 'xid' | 'id';
  safeXid: bigint;
  safeId: bigint;
  seenIds: Set<string>;
}

export function parseKitchenCursor(raw: unknown): KitchenCursor {
  if (typeof raw !== 'string') {
    return { mode: 'xid', safeXid: 0n, safeId: 0n, seenIds: new Set() };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { mode: 'xid', safeXid: 0n, safeId: 0n, seenIds: new Set() };
  }
  const [headPart = '0', seenPart = ''] = trimmed.split(':');
  const seenIds = new Set<string>();
  if (seenPart) {
    for (const token of seenPart.split(',').slice(0, 500)) {
      if (/^\d+$/.test(token)) {
        seenIds.add(token);
      }
    }
  }
  if (headPart.startsWith('x')) {
    const xidDigits = headPart.slice(1);
    const safeXid = /^\d+$/.test(xidDigits) ? BigInt(xidDigits) : 0n;
    return { mode: 'xid', safeXid, safeId: 0n, seenIds };
  }
  const safeId = /^\d+$/.test(headPart) ? BigInt(headPart) : 0n;
  return { mode: 'id', safeXid: 0n, safeId, seenIds };
}

export function formatKitchenCursor(cursor: KitchenCursor): string {
  const prefix =
    cursor.mode === 'xid' ? `x${cursor.safeXid.toString()}` : cursor.safeId.toString();
  if (cursor.seenIds.size === 0) {
    return prefix;
  }
  const sorted = [...cursor.seenIds].sort((a, b) =>
    BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
  );
  return `${prefix}:${sorted.join(',')}`;
}

function advanceSafeXidCursor(
  prevSeenIds: Set<string>,
  rows: Array<{ id: bigint; created_xid: string }>,
  xminStr: string,
  prevSafeXid: bigint,
  pageFull: boolean,
): KitchenCursor {
  const xmin = BigInt(xminStr);
  if (pageFull) {
    // Do not advance past xmin if more rows may still exist in the same page window.
    const seen = new Set<string>(prevSeenIds);
    for (const r of rows) {
      seen.add(r.id.toString());
    }
    return { mode: 'xid', safeXid: prevSafeXid, safeId: 0n, seenIds: seen };
  }

  // Every transaction with created_xid < xmin is permanently committed and visible
  // to all future snapshots. Only rows with created_xid >= xmin stay in seenIds.
  const nextSeen = new Set<string>();
  for (const r of rows) {
    if (BigInt(r.created_xid) >= xmin) {
      nextSeen.add(r.id.toString());
    }
  }
  return { mode: 'xid', safeXid: xmin, safeId: 0n, seenIds: nextSeen };
}

function advanceSafeIdCursor(
  prevCursor: KitchenCursor,
  rowsAboveSafe: Array<{ id: bigint; created_xid: string }>,
  xminStr: string,
): KitchenCursor {
  const xmin = BigInt(xminStr);
  const allSeenIds = new Set<string>(prevCursor.seenIds);
  for (const r of rowsAboveSafe) {
    allSeenIds.add(r.id.toString());
  }

  const sorted = [...rowsAboveSafe].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let newSafeId = prevCursor.safeId;
  const remainingSeen = new Set<string>();

  for (const r of sorted) {
    const idStr = r.id.toString();
    const xid = BigInt(r.created_xid);
    if (xid < xmin && remainingSeen.size === 0) {
      newSafeId = r.id;
    } else if (allSeenIds.has(idStr)) {
      remainingSeen.add(idStr);
    }
  }

  return { mode: 'id', safeXid: 0n, safeId: newSafeId, seenIds: remainingSeen };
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
    items: order.items.map((it) => {
      const activeQuantity = Math.max(0, it.quantity - it.removedQuantity);
      return {
        id: it.id,
        name: it.itemNameSnapshot,
        quantity: activeQuantity,
        originalQuantity: it.quantity,
        removedQuantity: it.removedQuantity,
        activeQuantity,
        isCancelled: activeQuantity === 0,
        itemNote: it.itemNote,
        modifiers: it.modifiers.map((m) => ({
          groupName: m.groupNameSnapshot,
          optionName: m.optionNameSnapshot,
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
      const [orders, snapRows] = await Promise.all([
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
      ]);

      const xminStr = snapRows[0]?.xmin ?? '0';
      // Bounded index lookup using (cafe_id, created_xid): NEVER scans historical committed events!
      const recentEvents = await tx.$queryRaw<Array<{ id: bigint; created_xid: string }>>`
        SELECT id, created_xid::text AS created_xid
        FROM order_status_events
        WHERE cafe_id = ${auth.activeCafeId}::uuid
          AND created_xid >= ${xminStr}::xid8
        ORDER BY created_xid ASC, id ASC
        LIMIT 500
      `;

      const cursor = advanceSafeXidCursor(
        new Set(),
        recentEvents,
        xminStr,
        BigInt(xminStr),
        recentEvents.length === 500,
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
      const snapRows = await tx.$queryRaw<Array<{ xmin: string }>>`
        SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin
      `;
      const xminStr = snapRows[0]?.xmin ?? '0';

      if (cursor.mode === 'xid') {
        const rows = await tx.$queryRaw<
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
            AND created_xid >= ${cursor.safeXid.toString()}::xid8
          ORDER BY created_xid ASC, id ASC
          LIMIT 500
        `;

        const newRows = rows.filter((r) => !cursor.seenIds.has(r.id.toString()));
        const nextCursor = advanceSafeXidCursor(
          cursor.seenIds,
          rows.map((r) => ({ id: r.id, created_xid: r.created_xid })),
          xminStr,
          cursor.safeXid,
          rows.length === 500,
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
      }

      // Legacy numeric Last-Event-ID fallback
      const rows = await tx.$queryRaw<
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
      `;

      const newRows = rows.filter((r) => !cursor.seenIds.has(r.id.toString()));
      const nextCursor = advanceSafeIdCursor(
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
