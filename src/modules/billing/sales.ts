import type {
  DiscountType,
  OrderChannel,
  OrderStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { allocateDiscountAcrossLines } from './payment-status.js';

export type SalesDbClient = PrismaClient | Prisma.TransactionClient;

export const VOID_ORDER_STATUSES: OrderStatus[] = ['CANCELLED', 'REJECTED', 'EXPIRED'];

/**
 * In-memory predicate mirroring `countableSalesOrderWhere` (single source of truth).
 */
export function isOrderCountedInSales(order: {
  orderStatus: OrderStatus;
  paymentStatus: string;
}): boolean {
  if (VOID_ORDER_STATUSES.includes(order.orderStatus)) return false;
  return (
    order.paymentStatus === 'PAID' ||
    order.paymentStatus === 'REFUNDED' ||
    order.orderStatus === 'COMPLETED'
  );
}

/**
 * Single authoritative filter for orders that count as a "sale":
 * - Must NOT be CANCELLED, REJECTED, or EXPIRED
 * - Must be fully PAID, REFUNDED, or COMPLETED
 * - Counted on its cafe `businessDate` (once per order); refunds are reported separately
 */
export function countableSalesOrderWhere(
  cafeId: string,
  businessDate: Date | { gte: Date; lte: Date },
): Prisma.OrderWhereInput {
  return {
    cafeId,
    businessDate,
    orderStatus: { notIn: VOID_ORDER_STATUSES },
    OR: [
      { paymentStatus: { in: ['PAID', 'REFUNDED'] } },
      { orderStatus: 'COMPLETED' },
    ],
  };
}

export interface CountableSalesOrderRow {
  id: string;
  tableSessionId: string | null;
  channel: OrderChannel;
  orderStatus: OrderStatus;
  businessDate: Date;
  subtotalPaise: number;
  discountPaise: number;
  taxTotalPaise: number;
  deliveryFeePaise: number;
  totalPaise: number;
  taxPricingModeSnapshot: 'INCLUSIVE' | 'EXCLUSIVE';
  completedAt: Date | null;
  createdAt: Date;
  items: Array<{
    id: string;
    menuItemId: string | null;
    itemNameSnapshot: string;
    unitPricePaiseSnapshot: number;
    modifiersTotalPaise: number;
    quantity: number;
    removedQuantity: number;
    taxRateBpsSnapshot: number;
    lineTotalPaise: number;
  }>;
}

function allocateLargestRemainder(totalPaise: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  if (totalWeight <= 0 || totalPaise === 0) {
    return weights.map((_, i) => (i === 0 ? totalPaise : 0));
  }
  const totalBig = BigInt(totalPaise);
  const weightBig = BigInt(totalWeight);
  const out = new Array<number>(weights.length).fill(0);
  let assigned = 0;
  const remainders: Array<{ idx: number; rem: bigint }> = [];
  for (let i = 0; i < weights.length; i++) {
    const num = totalBig * BigInt(weights[i]!);
    const floorVal = Number(num / weightBig);
    out[i] = floorVal;
    assigned += floorVal;
    remainders.push({ idx: i, rem: num % weightBig });
  }
  remainders.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx));
  let left = totalPaise - assigned;
  for (let r = 0; r < remainders.length && left > 0; r++) {
    out[remainders[r]!.idx] = out[remainders[r]!.idx]! + 1;
    left -= 1;
  }
  return out;
}

function roundAveragePaise(totalSalesPaise: bigint, billCount: number): number {
  if (billCount <= 0) return 0;
  const countBig = BigInt(billCount);
  return Number((totalSalesPaise + countBig / 2n) / countBig);
}

/**
 * Single shared sales aggregation used by:
 * - Day-End Closing preview & close (`billing.service.ts`)
 * - Owner Dashboard (`reports.service.ts`)
 * - Monthly Report (`reports.service.ts`)
 *
 * Guarantees exact paise parity across all three views and counts each order once.
 */
export async function aggregateCountableSalesOrders(
  db: SalesDbClient,
  cafeId: string,
  rawOrders: CountableSalesOrderRow[],
) {
  // Defensive deduplication so each order can never be counted twice.
  const seenIds = new Set<string>();
  const orders: CountableSalesOrderRow[] = [];
  for (const o of rawOrders) {
    if (seenIds.has(o.id)) continue;
    seenIds.add(o.id);
    orders.push(o);
  }

  let totalSalesPaise = 0n;
  let totalTaxPaise = 0n;
  let totalDiscountPaise = 0n;

  const billKeys = new Set<string>();
  const orderAllocatedSales = new Map<string, number>();
  const orderAllocatedTax = new Map<string, number>();
  const itemAgg = new Map<string, { name: string; quantity: number; revenuePaise: number }>();

  for (const o of orders) {
    if (o.tableSessionId !== null) continue;
    billKeys.add(`o:${o.id}`);
    totalSalesPaise += BigInt(o.totalPaise);
    totalTaxPaise += BigInt(o.taxTotalPaise);
    totalDiscountPaise += BigInt(o.discountPaise);
    orderAllocatedSales.set(o.id, o.totalPaise);
    orderAllocatedTax.set(o.id, o.taxTotalPaise);

    for (const it of o.items) {
      const activeQty = Math.max(0, it.quantity - it.removedQuantity);
      if (activeQty <= 0) continue;
      const key = it.menuItemId ?? `name:${it.itemNameSnapshot}`;
      const prev = itemAgg.get(key);
      if (prev) {
        prev.quantity += activeQty;
        prev.revenuePaise += it.lineTotalPaise;
      } else {
        itemAgg.set(key, {
          name: it.itemNameSnapshot,
          quantity: activeQty,
          revenuePaise: it.lineTotalPaise,
        });
      }
    }
  }

  // Group table-session orders by (businessDate, tableSessionId) so EVERY day matches Day-End verbatim.
  const sessionGroups = new Map<string, { sessionId: string; orders: CountableSalesOrderRow[] }>();
  for (const o of orders) {
    if (o.tableSessionId === null) continue;
    billKeys.add(`s:${o.tableSessionId}`);
    const dayStr = o.businessDate.toISOString().slice(0, 10);
    const gKey = `${dayStr}|${o.tableSessionId}`;
    const existing = sessionGroups.get(gKey);
    if (existing) existing.orders.push(o);
    else sessionGroups.set(gKey, { sessionId: o.tableSessionId, orders: [o] });
  }

  const uniqueSessionIds = [...new Set([...sessionGroups.values()].map((g) => g.sessionId))];
  const sessionDiscountMap = new Map<
    string,
    { discountType: DiscountType | null; discountValue: number | null }
  >();
  if (uniqueSessionIds.length > 0) {
    const sessions = await db.tableSession.findMany({
      where: { cafeId, id: { in: uniqueSessionIds } },
      select: { id: true, discountType: true, discountValue: true },
    });
    for (const s of sessions) {
      sessionDiscountMap.set(s.id, {
        discountType: s.discountType,
        discountValue: s.discountValue,
      });
    }
  }

  for (const grp of sessionGroups.values()) {
    const disc = sessionDiscountMap.get(grp.sessionId) ?? {
      discountType: null,
      discountValue: null,
    };
    const groupItems = grp.orders.flatMap((o) => o.items);
    const groupSubtotal = groupItems.reduce(
      (sum, i) =>
        sum +
        (i.unitPricePaiseSnapshot + i.modifiersTotalPaise) *
          Math.max(0, i.quantity - i.removedQuantity),
      0,
    );
    const effectiveDiscountValue =
      disc.discountType === 'FLAT_PAISE'
        ? Math.min(disc.discountValue ?? 0, groupSubtotal)
        : (disc.discountValue ?? 0);
    const deliveryFeePaise = grp.orders.reduce((sum, o) => sum + o.deliveryFeePaise, 0);
    const taxPricingMode = grp.orders[0]?.taxPricingModeSnapshot ?? 'INCLUSIVE';

    const calc = allocateDiscountAcrossLines({
      lines: groupItems,
      deliveryFeePaise,
      taxPricingMode,
      discountType: disc.discountType,
      discountValue: effectiveDiscountValue,
    });

    totalSalesPaise += BigInt(calc.totalPaise);
    totalTaxPaise += BigInt(calc.taxTotalPaise);
    totalDiscountPaise += BigInt(calc.discountPaise);

    const orderWeights = grp.orders.map(
      (o) =>
        o.items.reduce(
          (isum, i) =>
            isum +
            (i.unitPricePaiseSnapshot + i.modifiersTotalPaise) *
              Math.max(0, i.quantity - i.removedQuantity),
          0,
        ) + o.deliveryFeePaise,
    );
    const allocatedOrderSales = allocateLargestRemainder(calc.totalPaise, orderWeights);
    const allocatedOrderTax = allocateLargestRemainder(calc.taxTotalPaise, orderWeights);
    for (let i = 0; i < grp.orders.length; i++) {
      const ord = grp.orders[i]!;
      orderAllocatedSales.set(ord.id, allocatedOrderSales[i]!);
      orderAllocatedTax.set(ord.id, allocatedOrderTax[i]!);
    }

    const lineTotalById = new Map(calc.lines.map((l) => [l.id, l.lineTotalPaise]));
    for (const o of grp.orders) {
      for (const it of o.items) {
        const activeQty = Math.max(0, it.quantity - it.removedQuantity);
        if (activeQty <= 0) continue;
        const rev = lineTotalById.get(it.id) ?? it.lineTotalPaise;
        const key = it.menuItemId ?? `name:${it.itemNameSnapshot}`;
        const prev = itemAgg.get(key);
        if (prev) {
          prev.quantity += activeQty;
          prev.revenuePaise += rev;
        } else {
          itemAgg.set(key, {
            name: it.itemNameSnapshot,
            quantity: activeQty,
            revenuePaise: rev,
          });
        }
      }
    }
  }

  const rankedItems = [...itemAgg.entries()]
    .map(([key, v]) => ({
      key,
      name: v.name,
      quantity: v.quantity,
      revenuePaise: v.revenuePaise,
    }))
    .sort(
      (a, b) =>
        b.quantity - a.quantity ||
        b.revenuePaise - a.revenuePaise ||
        a.name.localeCompare(b.name),
    );

  const billCount = billKeys.size;
  return {
    orders,
    orderCount: orders.length,
    totalSalesPaise,
    totalTaxPaise,
    totalDiscountPaise,
    billCount,
    averageBillPaise: roundAveragePaise(totalSalesPaise, billCount),
    orderAllocatedSales,
    orderAllocatedTax,
    rankedItems,
  };
}
