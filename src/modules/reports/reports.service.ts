import type { OrderChannel, OrderStatus, PaymentMethod, PrismaClient } from '@prisma/client';
import { AppError, type StaffAuthContext } from '../../shared/types.js';
import {
  computeTableSessionTotals,
  getLocalDayUtcBounds,
  parseBusinessDate,
} from '../billing/billing.service.js';

const ALL_CHANNELS: OrderChannel[] = [
  'DINE_IN',
  'TAKEAWAY',
  'COUNTER',
  'TABLE_QR',
  'PRE_ARRIVAL',
  'DELIVERY',
];

const VOID_STATUSES: OrderStatus[] = ['CANCELLED', 'REJECTED', 'EXPIRED'];

const NOT_ADDED_YET = {
  status: 'NOT_ADDED_YET' as const,
  label: 'Not added yet',
  amountPaise: null as null,
};

function assertOwnerOrManager(auth: StaffAuthContext): void {
  if (auth.role !== 'OWNER' && auth.role !== 'MANAGER') {
    throw new AppError(403, 'FORBIDDEN', 'Dashboard and reports are only available to Owners and Managers.');
  }
}

export function getTodayBusinessDateStr(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function parseMonthParam(raw: string): {
  monthStr: string;
  startDateStr: string;
  endDateStr: string;
  daysInMonth: number;
  allDateStrs: string[];
} {
  if (!/^\d{4}-\d{2}$/.test(raw)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'month must use YYYY-MM format.');
  }
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid calendar month.');
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const startDateStr = `${raw}-01`;
  const endDateStr = `${raw}-${String(daysInMonth).padStart(2, '0')}`;
  const allDateStrs: string[] = [];
  for (let d = 1; d <= daysInMonth; d++) {
    allDateStrs.push(`${raw}-${String(d).padStart(2, '0')}`);
  }
  return { monthStr: raw, startDateStr, endDateStr, daysInMonth, allDateStrs };
}

function getLocalHour(date: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    hour12: false,
  }).formatToParts(date);
  let hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  if (hour === 24) hour = 0;
  return Math.max(0, Math.min(23, hour));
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

function buildPaymentSplit(
  paidPayments: Array<{ method: PaymentMethod; amountPaise: number }>,
  refunds: Array<{ method: PaymentMethod; amountPaise: number }>,
) {
  const methods: PaymentMethod[] = ['CASH', 'UPI', 'CARD'];
  const byMethod = {
    CASH: { method: 'CASH' as const, grossPaise: 0, refundedPaise: 0, netPaise: 0 },
    UPI: { method: 'UPI' as const, grossPaise: 0, refundedPaise: 0, netPaise: 0 },
    CARD: { method: 'CARD' as const, grossPaise: 0, refundedPaise: 0, netPaise: 0 },
  };
  for (const p of paidPayments) {
    if (methods.includes(p.method)) byMethod[p.method].grossPaise += p.amountPaise;
  }
  for (const r of refunds) {
    if (methods.includes(r.method)) byMethod[r.method].refundedPaise += r.amountPaise;
  }
  let totalGrossPaise = 0;
  let totalRefundsPaise = 0;
  let totalNetPaise = 0;
  for (const m of methods) {
    byMethod[m].netPaise = byMethod[m].grossPaise - byMethod[m].refundedPaise;
    totalGrossPaise += byMethod[m].grossPaise;
    totalRefundsPaise += byMethod[m].refundedPaise;
    totalNetPaise += byMethod[m].netPaise;
  }
  return {
    cash: byMethod.CASH,
    upi: byMethod.UPI,
    card: byMethod.CARD,
    list: [byMethod.CASH, byMethod.UPI, byMethod.CARD],
    totalGrossPaise,
    totalRefundsPaise,
    totalNetPaise,
  };
}

function roundAveragePaise(totalSalesPaise: bigint, billCount: number): number {
  if (billCount <= 0) return 0;
  const countBig = BigInt(billCount);
  return Number((totalSalesPaise + countBig / 2n) / countBig);
}

interface CompletedOrderRow {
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

/**
 * Shared exact sales aggregation matching `computeDayEndFigures` down to the single paise:
 * - Only COMPLETED orders in the requested businessDate range count toward sales & tax.
 * - Discounts (order-level & table-session-level, FLAT_PAISE clamped) are deducted.
 * - Cancelled/Rejected/Expired and open/uncompleted orders are excluded from sales.
 * - Refunds & waived amounts are reported separately (never subtracted from sales);
 *   payment split subtracts refunds per method to match day-end expectedCash/Upi/CardPaise.
 */
async function aggregateCompletedSales(
  prisma: PrismaClient,
  cafeId: string,
  completedOrders: CompletedOrderRow[],
) {
  let totalSalesPaise = 0n;
  let totalTaxPaise = 0n;
  let totalDiscountPaise = 0n;

  const billKeys = new Set<string>();
  const orderAllocatedSales = new Map<string, number>();
  const orderAllocatedTax = new Map<string, number>();
  const itemAgg = new Map<string, { name: string; quantity: number; revenuePaise: number }>();

  const standalone = completedOrders.filter((o) => o.tableSessionId === null);
  for (const o of standalone) {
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
        itemAgg.set(key, { name: it.itemNameSnapshot, quantity: activeQty, revenuePaise: it.lineTotalPaise });
      }
    }
  }

  // Group session orders by (businessDate, tableSessionId) so EVERY day matches day-end verbatim!
  const sessionGroups = new Map<string, { sessionId: string; orders: CompletedOrderRow[] }>();
  for (const o of completedOrders) {
    if (o.tableSessionId === null) continue;
    const dayStr = o.businessDate.toISOString().slice(0, 10);
    billKeys.add(`s:${o.tableSessionId}`);
    const gKey = `${dayStr}|${o.tableSessionId}`;
    const existing = sessionGroups.get(gKey);
    if (existing) existing.orders.push(o);
    else sessionGroups.set(gKey, { sessionId: o.tableSessionId, orders: [o] });
  }

  const uniqueSessionIds = [...new Set([...sessionGroups.values()].map((g) => g.sessionId))];
  const sessionDiscountMap = new Map<
    string,
    { discountType: 'FLAT_PAISE' | 'PERCENT_BPS' | null; discountValue: number | null }
  >();
  if (uniqueSessionIds.length > 0) {
    const sessions = await prisma.tableSession.findMany({
      where: { cafeId, id: { in: uniqueSessionIds } },
      select: { id: true, discountType: true, discountValue: true },
    });
    for (const s of sessions) {
      sessionDiscountMap.set(s.id, { discountType: s.discountType, discountValue: s.discountValue });
    }
  }

  for (const grp of sessionGroups.values()) {
    const disc = sessionDiscountMap.get(grp.sessionId) ?? { discountType: null, discountValue: null };
    const completedSubtotal = grp.orders.reduce(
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
    const effectiveDiscountValue =
      disc.discountType === 'FLAT_PAISE'
        ? Math.min(disc.discountValue ?? 0, completedSubtotal)
        : (disc.discountValue ?? 0);
    const totals = computeTableSessionTotals({
      discountType: disc.discountType,
      discountValue: effectiveDiscountValue,
      orders: grp.orders,
    });

    totalSalesPaise += BigInt(totals.totalPaise);
    totalTaxPaise += BigInt(totals.taxTotalPaise);
    totalDiscountPaise += BigInt(totals.discountPaise);

    // Allocate session net total & tax across its orders proportionally (exact integer paise sum).
    const orderWeights = grp.orders.map((o) =>
      o.items.reduce(
        (isum, i) =>
          isum +
          (i.unitPricePaiseSnapshot + i.modifiersTotalPaise) * Math.max(0, i.quantity - i.removedQuantity),
        0,
      ) + o.deliveryFeePaise,
    );
    const allocatedOrderSales = allocateLargestRemainder(totals.totalPaise, orderWeights);
    const allocatedOrderTax = allocateLargestRemainder(totals.taxTotalPaise, orderWeights);
    for (let i = 0; i < grp.orders.length; i++) {
      const ord = grp.orders[i]!;
      orderAllocatedSales.set(ord.id, allocatedOrderSales[i]!);
      orderAllocatedTax.set(ord.id, allocatedOrderTax[i]!);
    }

    // Track per-item revenue using exact recomputed line totals after table-session discount.
    const lineTotalById = new Map(totals.lines.map((l) => [l.id, l.lineTotalPaise]));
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
          itemAgg.set(key, { name: it.itemNameSnapshot, quantity: activeQty, revenuePaise: rev });
        }
      }
    }
  }

  const rankedItems = [...itemAgg.entries()]
    .map(([key, v]) => ({ key, name: v.name, quantity: v.quantity, revenuePaise: v.revenuePaise }))
    .sort((a, b) => b.quantity - a.quantity || b.revenuePaise - a.revenuePaise || a.name.localeCompare(b.name));

  const billCount = billKeys.size;
  return {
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

export async function getDashboardReport(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  dateParam?: string,
) {
  assertOwnerOrManager(auth);
  const cafe = await prisma.cafe.findUniqueOrThrow({
    where: { id: auth.activeCafeId },
    select: { name: true, timezone: true },
  });

  const businessDateStr = dateParam ?? getTodayBusinessDateStr(cafe.timezone);
  const businessDate = parseBusinessDate(businessDateStr);
  const { startUtc, endUtc } = getLocalDayUtcBounds(businessDateStr, cafe.timezone);

  const [completedOrders, cancelledCount, openCount, paidPayments, refunds, waivedPayments] =
    await Promise.all([
      prisma.order.findMany({
        where: { cafeId: auth.activeCafeId, businessDate, orderStatus: 'COMPLETED' },
        include: { items: true },
      }),
      prisma.order.count({
        where: {
          cafeId: auth.activeCafeId,
          businessDate,
          orderStatus: { in: VOID_STATUSES },
        },
      }),
      prisma.order.count({
        where: {
          cafeId: auth.activeCafeId,
          businessDate,
          orderStatus: { notIn: ['COMPLETED', ...VOID_STATUSES] },
        },
      }),
      prisma.payment.findMany({
        where: { cafeId: auth.activeCafeId, status: 'PAID', createdAt: { gte: startUtc, lt: endUtc } },
        select: { method: true, amountPaise: true },
      }),
      prisma.refund.findMany({
        where: { cafeId: auth.activeCafeId, refundedAt: { gte: startUtc, lt: endUtc } },
        select: { method: true, amountPaise: true },
      }),
      prisma.payment.findMany({
        where: { cafeId: auth.activeCafeId, status: 'WAIVED', createdAt: { gte: startUtc, lt: endUtc } },
        select: { amountPaise: true },
      }),
    ]);

  const agg = await aggregateCompletedSales(prisma, auth.activeCafeId, completedOrders);
  const paymentSplit = buildPaymentSplit(paidPayments, refunds);
  const totalWaivedPaise = waivedPayments.reduce((sum, p) => sum + p.amountPaise, 0);

  // 24 local-hour buckets (exact sum === totalSalesPaise)
  const salesByHour = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, '0')}:00`,
    orderCount: 0,
    salesPaise: 0,
  }));
  for (const o of completedOrders) {
    const h = getLocalHour(o.completedAt ?? o.createdAt, cafe.timezone);
    const bucket = salesByHour[h]!;
    bucket.orderCount += 1;
    bucket.salesPaise += agg.orderAllocatedSales.get(o.id) ?? 0;
  }

  return {
    cafeName: cafe.name,
    timezone: cafe.timezone,
    businessDate: businessDateStr,
    salesPaise: Number(agg.totalSalesPaise),
    salesPaiseString: agg.totalSalesPaise.toString(),
    taxPaise: Number(agg.totalTaxPaise),
    discountPaise: Number(agg.totalDiscountPaise),
    billCount: agg.billCount,
    completedOrderCount: completedOrders.length,
    averageBillPaise: agg.averageBillPaise,
    cancelledOrderCount: cancelledCount,
    openOrderCount: openCount,
    refundsPaise: paymentSplit.totalRefundsPaise,
    waivedPaise: totalWaivedPaise,
    paymentSplit,
    salesByHour,
    topItems: agg.rankedItems.slice(0, 10),
    expenses: NOT_ADDED_YET,
    profit: NOT_ADDED_YET,
  };
}

export async function getMonthlyReport(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  monthParam?: string,
) {
  assertOwnerOrManager(auth);
  const cafe = await prisma.cafe.findUniqueOrThrow({
    where: { id: auth.activeCafeId },
    select: { name: true, timezone: true },
  });

  const defaultMonth = getTodayBusinessDateStr(cafe.timezone).slice(0, 7);
  const { monthStr, startDateStr, endDateStr, allDateStrs } = parseMonthParam(monthParam ?? defaultMonth);
  const startDate = parseBusinessDate(startDateStr);
  const endDate = parseBusinessDate(endDateStr);
  const { startUtc } = getLocalDayUtcBounds(startDateStr, cafe.timezone);
  const { endUtc } = getLocalDayUtcBounds(endDateStr, cafe.timezone);

  const [completedOrders, cancelledCount, openCount, paidPayments, refunds, waivedPayments] =
    await Promise.all([
      prisma.order.findMany({
        where: {
          cafeId: auth.activeCafeId,
          businessDate: { gte: startDate, lte: endDate },
          orderStatus: 'COMPLETED',
        },
        include: { items: true },
      }),
      prisma.order.count({
        where: {
          cafeId: auth.activeCafeId,
          businessDate: { gte: startDate, lte: endDate },
          orderStatus: { in: VOID_STATUSES },
        },
      }),
      prisma.order.count({
        where: {
          cafeId: auth.activeCafeId,
          businessDate: { gte: startDate, lte: endDate },
          orderStatus: { notIn: ['COMPLETED', ...VOID_STATUSES] },
        },
      }),
      prisma.payment.findMany({
        where: { cafeId: auth.activeCafeId, status: 'PAID', createdAt: { gte: startUtc, lt: endUtc } },
        select: { method: true, amountPaise: true },
      }),
      prisma.refund.findMany({
        where: { cafeId: auth.activeCafeId, refundedAt: { gte: startUtc, lt: endUtc } },
        select: { method: true, amountPaise: true },
      }),
      prisma.payment.findMany({
        where: { cafeId: auth.activeCafeId, status: 'WAIVED', createdAt: { gte: startUtc, lt: endUtc } },
        select: { amountPaise: true },
      }),
    ]);

  const agg = await aggregateCompletedSales(prisma, auth.activeCafeId, completedOrders);
  const paymentSplit = buildPaymentSplit(paidPayments, refunds);
  const totalWaivedPaise = waivedPayments.reduce((sum, p) => sum + p.amountPaise, 0);

  // Sales by day (matches day-end totalSalesPaise for EVERY date in the month)
  const dailyMap = new Map<string, { date: string; day: number; salesPaise: number; billKeys: Set<string>; orderCount: number }>();
  for (const ds of allDateStrs) {
    dailyMap.set(ds, { date: ds, day: Number(ds.slice(8, 10)), salesPaise: 0, billKeys: new Set(), orderCount: 0 });
  }
  for (const o of completedOrders) {
    const ds = o.businessDate.toISOString().slice(0, 10);
    const bucket = dailyMap.get(ds);
    if (!bucket) continue;
    bucket.orderCount += 1;
    bucket.salesPaise += agg.orderAllocatedSales.get(o.id) ?? 0;
    bucket.billKeys.add(o.tableSessionId ? `s:${o.tableSessionId}` : `o:${o.id}`);
  }
  const salesByDay = allDateStrs.map((ds) => {
    const b = dailyMap.get(ds)!;
    return {
      date: b.date,
      day: b.day,
      salesPaise: b.salesPaise,
      billCount: b.billKeys.size,
      orderCount: b.orderCount,
    };
  });

  // Split by order type (channel)
  const byChannelMap = new Map<OrderChannel, { channel: OrderChannel; orderCount: number; salesPaise: number }>();
  for (const ch of ALL_CHANNELS) {
    byChannelMap.set(ch, { channel: ch, orderCount: 0, salesPaise: 0 });
  }
  for (const o of completedOrders) {
    const bucket = byChannelMap.get(o.channel);
    if (!bucket) continue;
    bucket.orderCount += 1;
    bucket.salesPaise += agg.orderAllocatedSales.get(o.id) ?? 0;
  }
  const byOrderType = ALL_CHANNELS.map((ch) => byChannelMap.get(ch)!);

  return {
    cafeName: cafe.name,
    timezone: cafe.timezone,
    month: monthStr,
    salesPaise: Number(agg.totalSalesPaise),
    salesPaiseString: agg.totalSalesPaise.toString(),
    taxPaise: Number(agg.totalTaxPaise),
    discountPaise: Number(agg.totalDiscountPaise),
    billCount: agg.billCount,
    completedOrderCount: completedOrders.length,
    averageBillPaise: agg.averageBillPaise,
    cancelledOrderCount: cancelledCount,
    openOrderCount: openCount,
    refundsPaise: paymentSplit.totalRefundsPaise,
    waivedPaise: totalWaivedPaise,
    paymentSplit,
    salesByDay,
    byOrderType,
    bestSellers: agg.rankedItems.slice(0, 20),
    expenses: NOT_ADDED_YET,
    profit: NOT_ADDED_YET,
  };
}
