import type { OrderChannel, OrderStatus, PaymentMethod, PrismaClient } from '@prisma/client';
import { AppError, type StaffAuthContext } from '../../shared/types.js';
import { getLocalDayUtcBounds, parseBusinessDate } from '../billing/billing.service.js';
import {
  VOID_ORDER_STATUSES,
  aggregateCountableSalesOrders,
  countableSalesOrderWhere,
  isOrderCountedInSales,
} from '../billing/sales.js';
import { computeDrawerCashOutPaise, computeExpensesSummary } from '../expenses/expenses.service.js';

const ALL_CHANNELS: OrderChannel[] = [
  'DINE_IN',
  'TAKEAWAY',
  'COUNTER',
  'TABLE_QR',
  'PRE_ARRIVAL',
  'DELIVERY',
];

const PROFIT_FORMULA = 'sales - tax - refunds - waived - expenses';

const NOT_ADDED_YET = {
  status: 'NOT_ADDED_YET' as const,
  label: 'Not added yet',
  amountPaise: null as null,
};

interface ProfitLinkableTarget {
  order: { orderStatus: OrderStatus; paymentStatus: string } | null;
  tableSession: {
    orders: Array<{ orderStatus: OrderStatus; paymentStatus: string }>;
  } | null;
}

function isTargetCountedInSales(target: ProfitLinkableTarget): boolean {
  if (target.order) return isOrderCountedInSales(target.order);
  if (target.tableSession) return target.tableSession.orders.some(isOrderCountedInSales);
  return false;
}

const PROFIT_TARGET_SELECT = {
  order: { select: { orderStatus: true, paymentStatus: true } },
  tableSession: {
    select: {
      orders: { select: { orderStatus: true, paymentStatus: true } },
    },
  },
} as const;

function buildExpensesAndProfit(input: {
  totalSalesPaise: bigint;
  totalTaxPaise: bigint;
  profitRefundsPaise: number;
  profitWaivedPaise: number;
  exp: Awaited<ReturnType<typeof computeExpensesSummary>>;
}) {
  if (!input.exp.hasExpenses) {
    return {
      expenses: NOT_ADDED_YET,
      profit: {
        ...NOT_ADDED_YET,
        formula: PROFIT_FORMULA,
        refundsSubtractedPaise: input.profitRefundsPaise,
        waivedSubtractedPaise: input.profitWaivedPaise,
      },
      expensesByCategory: [] as typeof input.exp.byCategory,
    };
  }
  const estimatedProfitBig =
    input.totalSalesPaise -
    input.totalTaxPaise -
    BigInt(input.profitRefundsPaise) -
    BigInt(input.profitWaivedPaise) -
    input.exp.totalExpensesPaiseBigInt;
  return {
    expenses: {
      status: 'RECORDED' as const,
      label: 'Expenses',
      amountPaise: input.exp.totalExpensesPaise,
      expenseCount: input.exp.expenseCount,
      vendorBillCount: input.exp.vendorBillCount,
    },
    profit: {
      status: 'ESTIMATED' as const,
      label: 'Estimated profit',
      formula: PROFIT_FORMULA,
      refundsSubtractedPaise: input.profitRefundsPaise,
      waivedSubtractedPaise: input.profitWaivedPaise,
      amountPaise: Number(estimatedProfitBig),
    },
    expensesByCategory: input.exp.byCategory,
  };
}

function assertOwnerOrManager(auth: StaffAuthContext): void {
  if (auth.role !== 'OWNER' && auth.role !== 'MANAGER') {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Dashboard and reports are only available to Owners and Managers.',
    );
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

  const [countableOrders, cancelledCount, openCount, paidPayments, refunds, waivedPayments, expSummary, drawerCashOutPaise] =
    await Promise.all([
      prisma.order.findMany({
        where: countableSalesOrderWhere(auth.activeCafeId, businessDate),
        include: { items: true },
      }),
      prisma.order.count({
        where: {
          cafeId: auth.activeCafeId,
          businessDate,
          orderStatus: { in: VOID_ORDER_STATUSES },
        },
      }),
      prisma.order.count({
        where: {
          cafeId: auth.activeCafeId,
          businessDate,
          orderStatus: { notIn: ['COMPLETED', ...VOID_ORDER_STATUSES] },
        },
      }),
      prisma.payment.findMany({
        where: { cafeId: auth.activeCafeId, status: 'PAID', createdAt: { gte: startUtc, lt: endUtc } },
        select: { method: true, amountPaise: true },
      }),
      prisma.refund.findMany({
        where: { cafeId: auth.activeCafeId, refundedAt: { gte: startUtc, lt: endUtc } },
        select: {
          method: true,
          amountPaise: true,
          payment: { select: PROFIT_TARGET_SELECT },
        },
      }),
      prisma.payment.findMany({
        where: { cafeId: auth.activeCafeId, status: 'WAIVED', createdAt: { gte: startUtc, lt: endUtc } },
        select: {
          amountPaise: true,
          ...PROFIT_TARGET_SELECT,
        },
      }),
      computeExpensesSummary(prisma, auth.activeCafeId, businessDate),
      computeDrawerCashOutPaise(prisma, auth.activeCafeId, businessDate),
    ]);

  const agg = await aggregateCountableSalesOrders(prisma, auth.activeCafeId, countableOrders);
  const paymentSplit = buildPaymentSplit(paidPayments, refunds);
  const totalWaivedPaise = waivedPayments.reduce((sum, p) => sum + p.amountPaise, 0);
  const profitRefundsPaise = refunds
    .filter((r) => isTargetCountedInSales(r.payment))
    .reduce((sum, r) => sum + r.amountPaise, 0);
  const profitWaivedPaise = waivedPayments
    .filter((p) => isTargetCountedInSales(p))
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const financial = buildExpensesAndProfit({
    totalSalesPaise: agg.totalSalesPaise,
    totalTaxPaise: agg.totalTaxPaise,
    profitRefundsPaise,
    profitWaivedPaise,
    exp: expSummary,
  });

  // 24 local-hour buckets (exact sum === totalSalesPaise)
  const salesByHour = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, '0')}:00`,
    orderCount: 0,
    salesPaise: 0,
  }));
  for (const o of agg.orders) {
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
    completedOrderCount: agg.orderCount,
    averageBillPaise: agg.averageBillPaise,
    cancelledOrderCount: cancelledCount,
    openOrderCount: openCount,
    refundsPaise: paymentSplit.totalRefundsPaise,
    waivedPaise: totalWaivedPaise,
    drawerCashOutPaise,
    expectedCashInDrawerPaise: paymentSplit.cash.netPaise - drawerCashOutPaise,
    paymentSplit,
    salesByHour,
    topItems: agg.rankedItems.slice(0, 10),
    expenses: financial.expenses,
    profit: financial.profit,
    expensesByCategory: financial.expensesByCategory,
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
  const { monthStr, startDateStr, endDateStr, allDateStrs } = parseMonthParam(
    monthParam ?? defaultMonth,
  );
  const startDate = parseBusinessDate(startDateStr);
  const endDate = parseBusinessDate(endDateStr);
  const { startUtc } = getLocalDayUtcBounds(startDateStr, cafe.timezone);
  const { endUtc } = getLocalDayUtcBounds(endDateStr, cafe.timezone);

  const [countableOrders, cancelledCount, openCount, paidPayments, refunds, waivedPayments, expSummary] =
    await Promise.all([
      prisma.order.findMany({
        where: countableSalesOrderWhere(auth.activeCafeId, { gte: startDate, lte: endDate }),
        include: { items: true },
      }),
      prisma.order.count({
        where: {
          cafeId: auth.activeCafeId,
          businessDate: { gte: startDate, lte: endDate },
          orderStatus: { in: VOID_ORDER_STATUSES },
        },
      }),
      prisma.order.count({
        where: {
          cafeId: auth.activeCafeId,
          businessDate: { gte: startDate, lte: endDate },
          orderStatus: { notIn: ['COMPLETED', ...VOID_ORDER_STATUSES] },
        },
      }),
      prisma.payment.findMany({
        where: { cafeId: auth.activeCafeId, status: 'PAID', createdAt: { gte: startUtc, lt: endUtc } },
        select: { method: true, amountPaise: true },
      }),
      prisma.refund.findMany({
        where: { cafeId: auth.activeCafeId, refundedAt: { gte: startUtc, lt: endUtc } },
        select: {
          method: true,
          amountPaise: true,
          payment: { select: PROFIT_TARGET_SELECT },
        },
      }),
      prisma.payment.findMany({
        where: { cafeId: auth.activeCafeId, status: 'WAIVED', createdAt: { gte: startUtc, lt: endUtc } },
        select: {
          amountPaise: true,
          ...PROFIT_TARGET_SELECT,
        },
      }),
      computeExpensesSummary(prisma, auth.activeCafeId, { gte: startDate, lte: endDate }),
    ]);

  const agg = await aggregateCountableSalesOrders(prisma, auth.activeCafeId, countableOrders);
  const paymentSplit = buildPaymentSplit(paidPayments, refunds);
  const totalWaivedPaise = waivedPayments.reduce((sum, p) => sum + p.amountPaise, 0);
  const profitRefundsPaise = refunds
    .filter((r) => isTargetCountedInSales(r.payment))
    .reduce((sum, r) => sum + r.amountPaise, 0);
  const profitWaivedPaise = waivedPayments
    .filter((p) => isTargetCountedInSales(p))
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const financial = buildExpensesAndProfit({
    totalSalesPaise: agg.totalSalesPaise,
    totalTaxPaise: agg.totalTaxPaise,
    profitRefundsPaise,
    profitWaivedPaise,
    exp: expSummary,
  });

  // Sales by day (matches Day-End totalSalesPaise for EVERY date in the month)
  const dailyMap = new Map<
    string,
    { date: string; day: number; salesPaise: number; billKeys: Set<string>; orderCount: number }
  >();
  for (const ds of allDateStrs) {
    dailyMap.set(ds, {
      date: ds,
      day: Number(ds.slice(8, 10)),
      salesPaise: 0,
      billKeys: new Set(),
      orderCount: 0,
    });
  }
  for (const o of agg.orders) {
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
  const byChannelMap = new Map<
    OrderChannel,
    { channel: OrderChannel; orderCount: number; salesPaise: number }
  >();
  for (const ch of ALL_CHANNELS) {
    byChannelMap.set(ch, { channel: ch, orderCount: 0, salesPaise: 0 });
  }
  for (const o of agg.orders) {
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
    completedOrderCount: agg.orderCount,
    averageBillPaise: agg.averageBillPaise,
    cancelledOrderCount: cancelledCount,
    openOrderCount: openCount,
    refundsPaise: paymentSplit.totalRefundsPaise,
    waivedPaise: totalWaivedPaise,
    paymentSplit,
    salesByDay,
    byOrderType,
    bestSellers: agg.rankedItems.slice(0, 20),
    expenses: financial.expenses,
    profit: financial.profit,
    expensesByCategory: financial.expensesByCategory,
  };
}
