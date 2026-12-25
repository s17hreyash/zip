import { randomUUID } from 'node:crypto';
import type {
  DiscountType,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { AppError, type CustomerAuthContext, type StaffAuthContext } from '../../shared/types.js';
import { writeAuditLog } from '../audit/audit.service.js';
import {
  MAX_INVOICE_SEQUENCE,
  buildInvoicePrefix,
  buildUpiQrPayload,
  formatInvoiceNumber,
  formatPaiseAsRupees,
  getIndianFinancialYear,
} from './invoice-format.js';
import {
  allocateDiscountAcrossLines,
  assertDiscountAllowedForRole,
  derivePaymentStatus,
  isTerminalVoidOrderStatus,
} from './payment-status.js';

type TxClient = Prisma.TransactionClient;

const ACTIVE_ORDER_EXCLUDE = ['CANCELLED', 'REJECTED', 'EXPIRED'] as const;
const OPEN_ORDER_STATUSES = [
  'PENDING_ACK',
  'PENDING_ACCEPTANCE',
  'NOT_YET',
  'PREPARING',
  'READY',
  'OUT_FOR_DELIVERY',
] as const;

function isUniqueConstraintError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002');
}

function parseBusinessDate(raw: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'businessDate must use YYYY-MM-DD format.');
  }
  const dt = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== raw) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid calendar businessDate.');
  }
  return dt;
}

/**
 * Converts a local calendar YYYY-MM-DD in `timezone` into UTC [startUtc, endUtc) timestamps.
 */
function getLocalDayUtcBounds(businessDateStr: string, timezone: string): { startUtc: Date; endUtc: Date } {
  const tzOffsetMs = (refUtc: Date): number => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(refUtc);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
    let hour = get('hour');
    if (hour === 24) hour = 0;
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
    return asUtc - refUtc.getTime();
  };

  const midnightNaive = new Date(`${businessDateStr}T00:00:00.000Z`);
  const startUtc = new Date(midnightNaive.getTime() - tzOffsetMs(midnightNaive));
  const nextMidnightNaive = new Date(midnightNaive.getTime() + 24 * 60 * 60 * 1000);
  const endUtc = new Date(nextMidnightNaive.getTime() - tzOffsetMs(nextMidnightNaive));
  return { startUtc, endUtc };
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
  return tx.device.create({
    data: {
      cafeId,
      deviceCode: wbTaken ? 'ON' : 'WB',
      label: 'Online Web Orders',
      deviceType: 'SHARED_POS_KITCHEN',
      osPlatform: 'web',
      isVirtualOnline: true,
    },
    select: { id: true, deviceCode: true },
  });
}

async function lockOrder(tx: TxClient, cafeId: string, orderId: string) {
  const found = await tx.order.findFirst({
    where: { id: orderId, cafeId },
    select: { id: true },
  });
  if (!found) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found.');
  }
  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${found.id}::uuid AND cafe_id = ${cafeId}::uuid FOR UPDATE`;
  return tx.order.findUniqueOrThrow({
    where: { id: found.id },
    include: { items: true, invoices: true },
  });
}

async function lockTableSession(tx: TxClient, cafeId: string, sessionId: string) {
  const found = await tx.tableSession.findFirst({
    where: { id: sessionId, cafeId },
    select: { id: true },
  });
  if (!found) {
    throw new AppError(404, 'NOT_FOUND', 'Table session not found.');
  }
  await tx.$queryRaw`SELECT id FROM table_sessions WHERE id = ${found.id}::uuid AND cafe_id = ${cafeId}::uuid FOR UPDATE`;
  return tx.tableSession.findUniqueOrThrow({
    where: { id: found.id },
    include: {
      orders: { include: { items: true } },
      invoices: true,
    },
  });
}

async function loadPaymentsAndRefundSum(
  tx: TxClient,
  cafeId: string,
  target: { orderId: string } | { tableSessionId: string },
) {
  const payments = await tx.payment.findMany({
    where: {
      cafeId,
      ...('orderId' in target
        ? { orderId: target.orderId }
        : { tableSessionId: target.tableSessionId }),
    },
    include: { refunds: true },
    orderBy: { createdAt: 'asc' },
  });

  const paidSumPaise = payments
    .filter((p) => p.status === 'PAID')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const pendingSumPaise = payments
    .filter((p) => p.status === 'PENDING_VERIFICATION')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const waivedSumPaise = payments
    .filter((p) => p.status === 'WAIVED')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const refundedSumPaise = payments.reduce(
    (sum, p) => sum + p.refunds.reduce((rs, r) => rs + r.amountPaise, 0),
    0,
  );

  return { payments, paidSumPaise, pendingSumPaise, waivedSumPaise, refundedSumPaise };
}

/**
 * Single authoritative calculation for a table session's consolidated bill totals
 * (shared across discount, payments, waive, UPI QR, and consolidated invoice).
 */
function computeTableSessionTotals(session: {
  discountType: DiscountType | null;
  discountValue: number | null;
  orders: Array<{
    id: string;
    orderStatus: string;
    subtotalPaise: number;
    discountPaise: number;
    deliveryFeePaise: number;
    taxPricingModeSnapshot: 'INCLUSIVE' | 'EXCLUSIVE';
    items: Array<{
      id: string;
      unitPricePaiseSnapshot: number;
      modifiersTotalPaise: number;
      quantity: number;
      taxRateBpsSnapshot: number;
    }>;
  }>;
}) {
  const activeOrders = session.orders.filter(
    (o) => !(ACTIVE_ORDER_EXCLUDE as readonly string[]).includes(o.orderStatus),
  );
  const allItems = activeOrders.flatMap((o) => o.items);
  const subtotalPaise = allItems.reduce(
    (sum, l) => sum + (l.unitPricePaiseSnapshot + l.modifiersTotalPaise) * l.quantity,
    0,
  );
  const deliveryFeePaise = activeOrders.reduce((sum, o) => sum + o.deliveryFeePaise, 0);
  const taxPricingMode = activeOrders[0]?.taxPricingModeSnapshot ?? 'INCLUSIVE';

  const calc = allocateDiscountAcrossLines({
    lines: allItems,
    deliveryFeePaise,
    taxPricingMode,
    discountType: session.discountType,
    discountValue: session.discountValue ?? 0,
  });

  return {
    activeOrders,
    subtotalPaise,
    discountPaise: calc.discountPaise,
    taxableAmountPaise: calc.taxableAmountPaise,
    cgstPaise: calc.cgstPaise,
    sgstPaise: calc.sgstPaise,
    taxTotalPaise: calc.taxTotalPaise,
    totalPaise: calc.totalPaise,
    taxPricingMode,
    lines: calc.lines,
  };
}

function serializePayment(p: {
  id: string;
  orderId: string | null;
  tableSessionId: string | null;
  method: PaymentMethod;
  status: PaymentStatus;
  amountPaise: number;
  upiReference: string | null;
  verifiedByUserId: string | null;
  verifiedAt: Date | null;
  waivedByUserId: string | null;
  waivedReason: string | null;
  waivedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: p.id,
    orderId: p.orderId,
    tableSessionId: p.tableSessionId,
    method: p.method,
    status: p.status,
    amountPaise: p.amountPaise,
    upiReference: p.upiReference,
    verifiedByUserId: p.verifiedByUserId,
    verifiedAt: p.verifiedAt?.toISOString() ?? null,
    waivedByUserId: p.waivedByUserId,
    waivedReason: p.waivedReason,
    waivedAt: p.waivedAt?.toISOString() ?? null,
    createdAt: p.createdAt.toISOString(),
  };
}

function serializeInvoice(inv: {
  id: string;
  orderId: string | null;
  tableSessionId: string | null;
  invoiceSeriesId: string;
  deviceId: string;
  gstin: string | null;
  financialYear: string;
  sequenceNumber: number;
  invoiceNumber: string;
  taxableAmountPaise: number;
  discountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  issuedAt: Date;
}) {
  return {
    id: inv.id,
    orderId: inv.orderId,
    tableSessionId: inv.tableSessionId,
    invoiceSeriesId: inv.invoiceSeriesId,
    deviceId: inv.deviceId,
    gstin: inv.gstin,
    financialYear: inv.financialYear,
    sequenceNumber: inv.sequenceNumber,
    invoiceNumber: inv.invoiceNumber,
    taxableAmountPaise: inv.taxableAmountPaise,
    discountPaise: inv.discountPaise,
    cgstPaise: inv.cgstPaise,
    sgstPaise: inv.sgstPaise,
    totalPaise: inv.totalPaise,
    issuedAt: inv.issuedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 1. Discounts (per-role caps, mandatory reason, pre-GST integer allocation)
// ---------------------------------------------------------------------------

export interface ApplyDiscountInput {
  discountType: DiscountType;
  discountValue: number;
  reason: string;
}

export async function applyOrderDiscount(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
  input: ApplyDiscountInput,
) {
  return prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, auth.activeCafeId, orderId);
    if (order.tableSessionId !== null) {
      throw new AppError(
        409,
        'USE_TABLE_SESSION_BILLING',
        'Apply discounts at the table session level for dine-in orders.',
      );
    }
    if (order.invoices.length > 0) {
      throw new AppError(
        409,
        'INVOICE_ALREADY_ISSUED',
        'Cannot modify discount after an invoice has been issued.',
      );
    }
    if (isTerminalVoidOrderStatus(order.orderStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot apply discount to an order in status ${order.orderStatus}.`,
      );
    }

    const trimmedReason = input.reason.trim();
    if (input.discountValue > 0 && trimmedReason.length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'A non-empty reason is required for discounts.');
    }

    const settings = await ensureCafeSettings(tx, auth.activeCafeId);
    const calc = allocateDiscountAcrossLines({
      lines: order.items,
      deliveryFeePaise: order.deliveryFeePaise,
      taxPricingMode: order.taxPricingModeSnapshot,
      discountType: input.discountValue === 0 ? null : input.discountType,
      discountValue: input.discountValue,
    });

    assertDiscountAllowedForRole({
      role: auth.role,
      maxStaffDiscountBps: settings.maxStaffDiscountBps,
      maxManagerDiscountBps: settings.maxManagerDiscountBps,
      maxManagerDiscountPaise: settings.maxManagerDiscountPaise,
      baseSubtotalPaise: order.subtotalPaise,
      discountType: input.discountValue === 0 ? null : input.discountType,
      discountValue: input.discountValue,
      discountPaise: calc.discountPaise,
    });

    const payState = await loadPaymentsAndRefundSum(tx, auth.activeCafeId, { orderId: order.id });
    if (calc.totalPaise < payState.paidSumPaise) {
      throw new AppError(
        409,
        'DISCOUNT_BELOW_PAID_AMOUNT',
        'Discount cannot reduce the order total below the amount already paid.',
      );
    }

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

    const nextPaymentStatus = derivePaymentStatus({
      targetTotalPaise: calc.totalPaise,
      isTerminalVoid: isTerminalVoidOrderStatus(order.orderStatus),
      payments: payState.payments,
      refundedSumPaise: payState.refundedSumPaise,
    });

    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        discountType: calc.discountPaise > 0 ? input.discountType : null,
        discountValue: calc.discountPaise > 0 ? input.discountValue : null,
        discountPaise: calc.discountPaise,
        discountReason: calc.discountPaise > 0 ? trimmedReason : null,
        discountAppliedByUserId: calc.discountPaise > 0 ? auth.userId : null,
        taxTotalPaise: calc.taxTotalPaise,
        totalPaise: calc.totalPaise,
        paymentStatus: nextPaymentStatus,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'order.discount_applied',
      entityType: 'order',
      entityId: order.id,
      reason: calc.discountPaise > 0 ? trimmedReason : 'DISCOUNT_CLEARED',
      metadata: {
        before: {
          discountPaise: order.discountPaise,
          taxTotalPaise: order.taxTotalPaise,
          totalPaise: order.totalPaise,
        },
        after: {
          discountType: updated.discountType,
          discountValue: updated.discountValue,
          discountPaise: updated.discountPaise,
          taxTotalPaise: updated.taxTotalPaise,
          totalPaise: updated.totalPaise,
        },
      },
    });

    return {
      orderId: updated.id,
      subtotalPaise: updated.subtotalPaise,
      discountType: updated.discountType,
      discountValue: updated.discountValue,
      discountPaise: updated.discountPaise,
      discountReason: updated.discountReason,
      taxTotalPaise: updated.taxTotalPaise,
      totalPaise: updated.totalPaise,
      paymentStatus: updated.paymentStatus,
    };
  });
}

export async function applyTableSessionDiscount(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  sessionId: string,
  input: ApplyDiscountInput,
) {
  return prisma.$transaction(async (tx) => {
    const session = await lockTableSession(tx, auth.activeCafeId, sessionId);
    if (session.invoices.length > 0) {
      throw new AppError(
        409,
        'INVOICE_ALREADY_ISSUED',
        'Cannot modify discount after the session invoice has been issued.',
      );
    }

    const activeOrders = session.orders.filter(
      (o) => !(ACTIVE_ORDER_EXCLUDE as readonly string[]).includes(o.orderStatus),
    );
    if (activeOrders.length === 0) {
      throw new AppError(422, 'NO_BILLABLE_ORDERS', 'Table session has no billable orders.');
    }

    const trimmedReason = input.reason.trim();
    if (input.discountValue > 0 && trimmedReason.length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'A non-empty reason is required for discounts.');
    }

    const settings = await ensureCafeSettings(tx, auth.activeCafeId);
    const preview = computeTableSessionTotals({
      discountType: input.discountValue === 0 ? null : input.discountType,
      discountValue: input.discountValue,
      orders: session.orders,
    });

    assertDiscountAllowedForRole({
      role: auth.role,
      maxStaffDiscountBps: settings.maxStaffDiscountBps,
      maxManagerDiscountBps: settings.maxManagerDiscountBps,
      maxManagerDiscountPaise: settings.maxManagerDiscountPaise,
      baseSubtotalPaise: preview.subtotalPaise,
      discountType: input.discountValue === 0 ? null : input.discountType,
      discountValue: input.discountValue,
      discountPaise: preview.discountPaise,
    });

    const payState = await loadPaymentsAndRefundSum(tx, auth.activeCafeId, {
      tableSessionId: session.id,
    });
    if (preview.totalPaise < payState.paidSumPaise) {
      throw new AppError(
        409,
        'DISCOUNT_BELOW_PAID_AMOUNT',
        'Discount cannot reduce the session total below the amount already paid.',
      );
    }

    const nextPaymentStatus = derivePaymentStatus({
      targetTotalPaise: preview.totalPaise,
      isTerminalVoid: false,
      payments: payState.payments,
      refundedSumPaise: payState.refundedSumPaise,
    });

    const now = new Date();
    const updated = await tx.tableSession.update({
      where: { id: session.id },
      data: {
        discountType: preview.discountPaise > 0 ? input.discountType : null,
        discountValue: preview.discountPaise > 0 ? input.discountValue : null,
        discountPaise: preview.discountPaise,
        discountReason: preview.discountPaise > 0 ? trimmedReason : null,
        discountAppliedByUserId: preview.discountPaise > 0 ? auth.userId : null,
        paymentStatus: nextPaymentStatus,
        lastActivityAt: now,
      },
    });

    await tx.order.updateMany({
      where: {
        cafeId: auth.activeCafeId,
        tableSessionId: session.id,
        orderStatus: { notIn: [...ACTIVE_ORDER_EXCLUDE] },
      },
      data: { paymentStatus: nextPaymentStatus },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'table_session.discount_applied',
      entityType: 'table_session',
      entityId: session.id,
      reason: preview.discountPaise > 0 ? trimmedReason : 'DISCOUNT_CLEARED',
      metadata: {
        before: { discountPaise: session.discountPaise },
        after: {
          discountType: updated.discountType,
          discountValue: updated.discountValue,
          discountPaise: updated.discountPaise,
          taxTotalPaise: preview.taxTotalPaise,
          totalPaise: preview.totalPaise,
        },
      },
    });

    return {
      tableSessionId: updated.id,
      subtotalPaise: preview.subtotalPaise,
      discountType: updated.discountType,
      discountValue: updated.discountValue,
      discountPaise: updated.discountPaise,
      discountReason: updated.discountReason,
      taxTotalPaise: preview.taxTotalPaise,
      totalPaise: preview.totalPaise,
      paymentStatus: nextPaymentStatus,
    };
  });
}

// ---------------------------------------------------------------------------
// 2. Split Payments, Verify, Waive & Refunds (serialized FOR UPDATE)
// ---------------------------------------------------------------------------

export interface RecordPaymentInput {
  idempotencyKey?: string | undefined;
  method: PaymentMethod;
  amountPaise: number;
  status?: 'PAID' | 'PENDING_VERIFICATION' | undefined;
  upiReference?: string | undefined;
}

export async function recordOrderPayment(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
  input: RecordPaymentInput,
) {
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'amountPaise must be a positive integer.');
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, auth.activeCafeId, orderId);
      if (order.tableSessionId !== null) {
        throw new AppError(
          409,
          'USE_TABLE_SESSION_BILLING',
          'Record payments at the table session level for dine-in orders.',
        );
      }

      if (input.idempotencyKey) {
        const existing = await tx.payment.findFirst({
          where: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
        });
        if (existing) {
          if (
            existing.orderId !== order.id ||
            existing.method !== input.method ||
            existing.amountPaise !== input.amountPaise
          ) {
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'This Idempotency-Key was already used for a different payment.',
            );
          }
          const payState = await loadPaymentsAndRefundSum(tx, auth.activeCafeId, {
            orderId: order.id,
          });
          return {
            statusCode: 200 as const,
            data: {
              payment: serializePayment(existing),
              paymentStatus: order.paymentStatus,
              paidPaise: payState.paidSumPaise,
              waivedPaise: payState.waivedSumPaise,
              remainingPaise: Math.max(
                0,
                order.totalPaise - payState.paidSumPaise - payState.waivedSumPaise,
              ),
              totalPaise: order.totalPaise,
              replayed: true,
            },
          };
        }
      }

      if (isTerminalVoidOrderStatus(order.orderStatus)) {
        throw new AppError(
          409,
          'INVALID_STATE_TRANSITION',
          `Cannot record payment for an order in status ${order.orderStatus}.`,
        );
      }

      const payState = await loadPaymentsAndRefundSum(tx, auth.activeCafeId, { orderId: order.id });
      const committedPaise =
        payState.paidSumPaise + payState.pendingSumPaise + payState.waivedSumPaise;
      if (committedPaise + input.amountPaise > order.totalPaise) {
        throw new AppError(
          409,
          'OVERPAYMENT_NOT_ALLOWED',
          'Payment amount would exceed the order total.',
          {
            totalPaise: order.totalPaise,
            paidPaise: payState.paidSumPaise,
            pendingPaise: payState.pendingSumPaise,
            waivedPaise: payState.waivedSumPaise,
          },
        );
      }

      const now = new Date();
      const paymentStatusRow = input.status ?? 'PAID';
      const created = await tx.payment.create({
        data: {
          cafeId: auth.activeCafeId,
          orderId: order.id,
          tableSessionId: null,
          method: input.method,
          status: paymentStatusRow,
          amountPaise: input.amountPaise,
          idempotencyKey: input.idempotencyKey ?? null,
          upiReference: input.upiReference?.trim() || null,
          verifiedByUserId: paymentStatusRow === 'PAID' ? auth.userId : null,
          verifiedAt: paymentStatusRow === 'PAID' ? now : null,
        },
      });

      const allPayments = [...payState.payments, created];
      const nextStatus = derivePaymentStatus({
        targetTotalPaise: order.totalPaise,
        isTerminalVoid: isTerminalVoidOrderStatus(order.orderStatus),
        payments: allPayments,
        refundedSumPaise: payState.refundedSumPaise,
      });

      await tx.order.update({
        where: { id: order.id },
        data: { paymentStatus: nextStatus },
      });

      const newPaid =
        payState.paidSumPaise + (paymentStatusRow === 'PAID' ? input.amountPaise : 0);

      await writeAuditLog(tx, {
        cafeId: auth.activeCafeId,
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'payment.recorded',
        entityType: 'payment',
        entityId: created.id,
        metadata: {
          orderId: order.id,
          method: created.method,
          status: created.status,
          amountPaise: created.amountPaise,
          orderPaymentStatus: nextStatus,
        },
      });

      return {
        statusCode: 201 as const,
        data: {
          payment: serializePayment(created),
          paymentStatus: nextStatus,
          paidPaise: newPaid,
          waivedPaise: payState.waivedSumPaise,
          remainingPaise: Math.max(0, order.totalPaise - newPaid - payState.waivedSumPaise),
          totalPaise: order.totalPaise,
          replayed: false,
        },
      };
    });
  } catch (err) {
    if (input.idempotencyKey && isUniqueConstraintError(err)) {
      const winner = await prisma.payment.findFirst({
        where: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
      });
      if (winner && winner.orderId === orderId) {
        const order = await prisma.order.findFirstOrThrow({
          where: { id: orderId, cafeId: auth.activeCafeId },
        });
        const payState = await prisma.$transaction((tx) =>
          loadPaymentsAndRefundSum(tx, auth.activeCafeId, { orderId }),
        );
        return {
          statusCode: 200 as const,
          data: {
            payment: serializePayment(winner),
            paymentStatus: order.paymentStatus,
            paidPaise: payState.paidSumPaise,
            waivedPaise: payState.waivedSumPaise,
            remainingPaise: Math.max(
              0,
              order.totalPaise - payState.paidSumPaise - payState.waivedSumPaise,
            ),
            totalPaise: order.totalPaise,
            replayed: true,
          },
        };
      }
    }
    throw err;
  }
}

export async function recordTableSessionPayment(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  sessionId: string,
  input: RecordPaymentInput,
) {
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'amountPaise must be a positive integer.');
  }

  return prisma.$transaction(async (tx) => {
    const session = await lockTableSession(tx, auth.activeCafeId, sessionId);
    const totals = computeTableSessionTotals(session);
    if (totals.activeOrders.length === 0) {
      throw new AppError(422, 'NO_BILLABLE_ORDERS', 'Table session has no billable orders.');
    }

    if (input.idempotencyKey) {
      const existing = await tx.payment.findFirst({
        where: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) {
        if (
          existing.tableSessionId !== session.id ||
          existing.method !== input.method ||
          existing.amountPaise !== input.amountPaise
        ) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'This Idempotency-Key was already used for a different payment.',
          );
        }
        const payState = await loadPaymentsAndRefundSum(tx, auth.activeCafeId, {
          tableSessionId: session.id,
        });
        return {
          statusCode: 200 as const,
          data: {
            payment: serializePayment(existing),
            paymentStatus: session.paymentStatus,
            paidPaise: payState.paidSumPaise,
            waivedPaise: payState.waivedSumPaise,
            remainingPaise: Math.max(
              0,
              totals.totalPaise - payState.paidSumPaise - payState.waivedSumPaise,
            ),
            totalPaise: totals.totalPaise,
            replayed: true,
          },
        };
      }
    }

    const payState = await loadPaymentsAndRefundSum(tx, auth.activeCafeId, {
      tableSessionId: session.id,
    });
    const committedPaise =
      payState.paidSumPaise + payState.pendingSumPaise + payState.waivedSumPaise;
    if (committedPaise + input.amountPaise > totals.totalPaise) {
      throw new AppError(
        409,
        'OVERPAYMENT_NOT_ALLOWED',
        'Payment amount would exceed the table session total.',
        {
          totalPaise: totals.totalPaise,
          paidPaise: payState.paidSumPaise,
          pendingPaise: payState.pendingSumPaise,
          waivedPaise: payState.waivedSumPaise,
        },
      );
    }

    const now = new Date();
    const paymentStatusRow = input.status ?? 'PAID';
    const created = await tx.payment.create({
      data: {
        cafeId: auth.activeCafeId,
        orderId: null,
        tableSessionId: session.id,
        method: input.method,
        status: paymentStatusRow,
        amountPaise: input.amountPaise,
        idempotencyKey: input.idempotencyKey ?? null,
        upiReference: input.upiReference?.trim() || null,
        verifiedByUserId: paymentStatusRow === 'PAID' ? auth.userId : null,
        verifiedAt: paymentStatusRow === 'PAID' ? now : null,
      },
    });

    const allPayments = [...payState.payments, created];
    const nextStatus = derivePaymentStatus({
      targetTotalPaise: totals.totalPaise,
      isTerminalVoid: false,
      payments: allPayments,
      refundedSumPaise: payState.refundedSumPaise,
    });

    await tx.tableSession.update({
      where: { id: session.id },
      data: { paymentStatus: nextStatus, lastActivityAt: now },
    });
    await tx.order.updateMany({
      where: {
        cafeId: auth.activeCafeId,
        tableSessionId: session.id,
        orderStatus: { notIn: [...ACTIVE_ORDER_EXCLUDE] },
      },
      data: { paymentStatus: nextStatus },
    });

    const newPaid = payState.paidSumPaise + (paymentStatusRow === 'PAID' ? input.amountPaise : 0);

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'payment.session_recorded',
      entityType: 'payment',
      entityId: created.id,
      metadata: {
        tableSessionId: session.id,
        method: created.method,
        status: created.status,
        amountPaise: created.amountPaise,
        sessionPaymentStatus: nextStatus,
      },
    });

    return {
      statusCode: 201 as const,
      data: {
        payment: serializePayment(created),
        paymentStatus: nextStatus,
        paidPaise: newPaid,
        waivedPaise: payState.waivedSumPaise,
        remainingPaise: Math.max(0, totals.totalPaise - newPaid - payState.waivedSumPaise),
        totalPaise: totals.totalPaise,
        replayed: false,
      },
    };
  });
}

export async function verifyPayment(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  paymentId: string,
  input: { status: 'PAID' | 'FAILED'; upiReference?: string | undefined },
) {
  return prisma.$transaction(async (tx) => {
    const initial = await tx.payment.findFirst({
      where: { id: paymentId, cafeId: auth.activeCafeId },
      select: { id: true, orderId: true, tableSessionId: true },
    });
    if (!initial) {
      throw new AppError(404, 'NOT_FOUND', 'Payment not found.');
    }

    let targetTotalPaise = 0;
    let isVoid = false;
    if (initial.orderId) {
      const order = await lockOrder(tx, auth.activeCafeId, initial.orderId);
      targetTotalPaise = order.totalPaise;
      isVoid = isTerminalVoidOrderStatus(order.orderStatus);
    } else if (initial.tableSessionId) {
      const session = await lockTableSession(tx, auth.activeCafeId, initial.tableSessionId);
      targetTotalPaise = computeTableSessionTotals(session).totalPaise;
    }

    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${initial.id}::uuid AND cafe_id = ${auth.activeCafeId}::uuid FOR UPDATE`;
    const lockedPayment = await tx.payment.findUniqueOrThrow({ where: { id: initial.id } });
    if (lockedPayment.status !== 'PENDING_VERIFICATION') {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot verify payment in status ${lockedPayment.status}.`,
      );
    }

    const payState = await loadPaymentsAndRefundSum(
      tx,
      auth.activeCafeId,
      initial.orderId
        ? { orderId: initial.orderId }
        : { tableSessionId: initial.tableSessionId! },
    );

    if (input.status === 'PAID') {
      const otherPaid = payState.payments
        .filter((p) => p.id !== lockedPayment.id && p.status === 'PAID')
        .reduce((sum, p) => sum + p.amountPaise, 0);
      if (otherPaid + lockedPayment.amountPaise > targetTotalPaise) {
        throw new AppError(
          409,
          'OVERPAYMENT_NOT_ALLOWED',
          'Verifying this payment would exceed the bill total.',
        );
      }
    }

    const now = new Date();
    const updatedPayment = await tx.payment.update({
      where: { id: lockedPayment.id },
      data: {
        status: input.status,
        verifiedByUserId: auth.userId,
        verifiedAt: now,
        ...(input.upiReference !== undefined ? { upiReference: input.upiReference.trim() || null } : {}),
      },
    });

    const updatedList = payState.payments.map((p) => (p.id === updatedPayment.id ? updatedPayment : p));
    const nextStatus = derivePaymentStatus({
      targetTotalPaise,
      isTerminalVoid: isVoid,
      payments: updatedList,
      refundedSumPaise: payState.refundedSumPaise,
    });

    if (initial.orderId) {
      await tx.order.update({
        where: { id: initial.orderId },
        data: { paymentStatus: nextStatus },
      });
    } else if (initial.tableSessionId) {
      await tx.tableSession.update({
        where: { id: initial.tableSessionId },
        data: { paymentStatus: nextStatus, lastActivityAt: now },
      });
      await tx.order.updateMany({
        where: {
          cafeId: auth.activeCafeId,
          tableSessionId: initial.tableSessionId,
          orderStatus: { notIn: [...ACTIVE_ORDER_EXCLUDE] },
        },
        data: { paymentStatus: nextStatus },
      });
    }

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'payment.verified',
      entityType: 'payment',
      entityId: updatedPayment.id,
      metadata: {
        status: input.status,
        orderId: initial.orderId,
        tableSessionId: initial.tableSessionId,
        parentPaymentStatus: nextStatus,
      },
    });

    return {
      payment: serializePayment(updatedPayment),
      paymentStatus: nextStatus,
    };
  });
}

export async function waiveOrderBalance(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
  reason: string,
) {
  const trimmedReason = reason.trim();
  if (trimmedReason.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A non-empty reason is required to waive a balance.');
  }

  return prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, auth.activeCafeId, orderId);
    if (order.tableSessionId !== null) {
      throw new AppError(
        409,
        'USE_TABLE_SESSION_BILLING',
        'Waive balances at the table session level for dine-in orders.',
      );
    }

    const payState = await loadPaymentsAndRefundSum(tx, auth.activeCafeId, { orderId: order.id });
    const remainingPaise = Math.max(
      0,
      order.totalPaise - payState.paidSumPaise - payState.waivedSumPaise,
    );
    if (remainingPaise === 0) {
      throw new AppError(409, 'ALREADY_SETTLED', 'Order balance is already settled.');
    }

    const now = new Date();
    const waived = await tx.payment.create({
      data: {
        cafeId: auth.activeCafeId,
        orderId: order.id,
        tableSessionId: null,
        method: 'CASH',
        status: 'WAIVED',
        amountPaise: remainingPaise,
        waivedByUserId: auth.userId,
        waivedReason: trimmedReason,
        waivedAt: now,
      },
    });

    const nextStatus = derivePaymentStatus({
      targetTotalPaise: order.totalPaise,
      isTerminalVoid: isTerminalVoidOrderStatus(order.orderStatus),
      payments: [...payState.payments, waived],
      refundedSumPaise: payState.refundedSumPaise,
    });

    await tx.order.update({
      where: { id: order.id },
      data: { paymentStatus: nextStatus },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'payment.waived',
      entityType: 'order',
      entityId: order.id,
      reason: trimmedReason,
      metadata: {
        paymentId: waived.id,
        waivedPaise: remainingPaise,
        paymentStatus: nextStatus,
      },
    });

    return {
      payment: serializePayment(waived),
      paymentStatus: nextStatus,
      waivedPaise: remainingPaise,
    };
  });
}

export async function waiveTableSessionBalance(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  sessionId: string,
  reason: string,
) {
  const trimmedReason = reason.trim();
  if (trimmedReason.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A non-empty reason is required to waive a balance.');
  }

  return prisma.$transaction(async (tx) => {
    const session = await lockTableSession(tx, auth.activeCafeId, sessionId);
    const totals = computeTableSessionTotals(session);
    if (totals.activeOrders.length === 0) {
      throw new AppError(422, 'NO_BILLABLE_ORDERS', 'Table session has no billable orders.');
    }

    const payState = await loadPaymentsAndRefundSum(tx, auth.activeCafeId, {
      tableSessionId: session.id,
    });
    const remainingPaise = Math.max(
      0,
      totals.totalPaise - payState.paidSumPaise - payState.waivedSumPaise,
    );
    if (remainingPaise === 0) {
      throw new AppError(409, 'ALREADY_SETTLED', 'Table session balance is already settled.');
    }

    const now = new Date();
    const waived = await tx.payment.create({
      data: {
        cafeId: auth.activeCafeId,
        orderId: null,
        tableSessionId: session.id,
        method: 'CASH',
        status: 'WAIVED',
        amountPaise: remainingPaise,
        waivedByUserId: auth.userId,
        waivedReason: trimmedReason,
        waivedAt: now,
      },
    });

    const nextStatus = derivePaymentStatus({
      targetTotalPaise: totals.totalPaise,
      isTerminalVoid: false,
      payments: [...payState.payments, waived],
      refundedSumPaise: payState.refundedSumPaise,
    });

    await tx.tableSession.update({
      where: { id: session.id },
      data: { paymentStatus: nextStatus, lastActivityAt: now },
    });
    await tx.order.updateMany({
      where: {
        cafeId: auth.activeCafeId,
        tableSessionId: session.id,
        orderStatus: { notIn: [...ACTIVE_ORDER_EXCLUDE] },
      },
      data: { paymentStatus: nextStatus },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'payment.session_waived',
      entityType: 'table_session',
      entityId: session.id,
      reason: trimmedReason,
      metadata: {
        paymentId: waived.id,
        waivedPaise: remainingPaise,
        paymentStatus: nextStatus,
      },
    });

    return {
      payment: serializePayment(waived),
      paymentStatus: nextStatus,
      waivedPaise: remainingPaise,
    };
  });
}

export async function recordRefund(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  paymentId: string,
  input: {
    amountPaise: number;
    method: PaymentMethod;
    reference?: string | undefined;
    reason: string;
  },
) {
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'amountPaise must be a positive integer.');
  }
  const trimmedReason = input.reason.trim();
  if (trimmedReason.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A non-empty reason is required for refunds.');
  }

  return prisma.$transaction(async (tx) => {
    const initial = await tx.payment.findFirst({
      where: { id: paymentId, cafeId: auth.activeCafeId },
      select: { id: true, orderId: true, tableSessionId: true },
    });
    if (!initial) {
      throw new AppError(404, 'NOT_FOUND', 'Payment not found.');
    }

    let targetTotalPaise = 0;
    let isVoid = false;
    if (initial.orderId) {
      const order = await lockOrder(tx, auth.activeCafeId, initial.orderId);
      targetTotalPaise = order.totalPaise;
      isVoid = isTerminalVoidOrderStatus(order.orderStatus);
    } else if (initial.tableSessionId) {
      const session = await lockTableSession(tx, auth.activeCafeId, initial.tableSessionId);
      targetTotalPaise = computeTableSessionTotals(session).totalPaise;
    }

    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${initial.id}::uuid AND cafe_id = ${auth.activeCafeId}::uuid FOR UPDATE`;
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: initial.id },
      include: { refunds: true },
    });
    if (payment.status !== 'PAID') {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot refund a payment in status ${payment.status}.`,
      );
    }

    const alreadyRefunded = payment.refunds.reduce((sum, r) => sum + r.amountPaise, 0);
    if (alreadyRefunded + input.amountPaise > payment.amountPaise) {
      throw new AppError(
        409,
        'REFUND_EXCEEDS_PAYMENT',
        'Refund amount exceeds the remaining refundable amount on this payment.',
      );
    }

    const refund = await tx.refund.create({
      data: {
        cafeId: auth.activeCafeId,
        paymentId: payment.id,
        amountPaise: input.amountPaise,
        method: input.method,
        reference: input.reference?.trim() || null,
        reason: trimmedReason,
        refundedByUserId: auth.userId,
      },
    });

    const payState = await loadPaymentsAndRefundSum(
      tx,
      auth.activeCafeId,
      initial.orderId
        ? { orderId: initial.orderId }
        : { tableSessionId: initial.tableSessionId! },
    );

    const nextStatus = derivePaymentStatus({
      targetTotalPaise,
      isTerminalVoid: isVoid,
      payments: payState.payments,
      refundedSumPaise: payState.refundedSumPaise,
    });

    if (initial.orderId) {
      await tx.order.update({
        where: { id: initial.orderId },
        data: { paymentStatus: nextStatus },
      });
    } else if (initial.tableSessionId) {
      await tx.tableSession.update({
        where: { id: initial.tableSessionId },
        data: { paymentStatus: nextStatus, lastActivityAt: new Date() },
      });
      await tx.order.updateMany({
        where: {
          cafeId: auth.activeCafeId,
          tableSessionId: initial.tableSessionId,
          orderStatus: { notIn: [...ACTIVE_ORDER_EXCLUDE] },
        },
        data: { paymentStatus: nextStatus },
      });
    }

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'payment.refunded',
      entityType: 'refund',
      entityId: refund.id,
      reason: trimmedReason,
      metadata: {
        paymentId: payment.id,
        amountPaise: refund.amountPaise,
        method: refund.method,
        parentPaymentStatus: nextStatus,
      },
    });

    return {
      refund: {
        id: refund.id,
        paymentId: refund.paymentId,
        amountPaise: refund.amountPaise,
        method: refund.method,
        reference: refund.reference,
        reason: refund.reason,
        refundedAt: refund.refundedAt.toISOString(),
      },
      paymentStatus: nextStatus,
    };
  });
}

// ---------------------------------------------------------------------------
// 3. Monotonic 16-char Invoices (Zero duplicates, zero gaps under concurrency)
// ---------------------------------------------------------------------------

async function allocateNextInvoiceNumberInTx(
  tx: TxClient,
  input: {
    cafeId: string;
    invoiceCafeCode: string;
    deviceId: string;
    deviceCode: string;
    financialYear: string;
  },
): Promise<{ invoiceSeriesId: string; sequenceNumber: number; invoiceNumber: string }> {
  const prefix = buildInvoicePrefix(input.invoiceCafeCode, input.deviceCode, input.financialYear);

  // Safe inside Postgres tx: ON CONFLICT DO NOTHING never aborts the transaction!
  const newSeriesId = randomUUID();
  await tx.$executeRaw`
    INSERT INTO invoice_series (id, cafe_id, device_id, financial_year, prefix, last_sequence_number, created_at, updated_at)
    VALUES (${newSeriesId}::uuid, ${input.cafeId}::uuid, ${input.deviceId}::uuid, ${input.financialYear}, ${prefix}, 0, now(), now())
    ON CONFLICT (cafe_id, device_id, financial_year) DO NOTHING
  `;

  const locked = await tx.$queryRaw<
    Array<{ id: string; prefix: string; last_sequence_number: number }>
  >`
    SELECT id, prefix, last_sequence_number
    FROM invoice_series
    WHERE cafe_id = ${input.cafeId}::uuid
      AND device_id = ${input.deviceId}::uuid
      AND financial_year = ${input.financialYear}
    FOR UPDATE
  `;
  const row = locked[0];
  if (!row) {
    throw new AppError(500, 'INTERNAL_ERROR', 'Failed to lock invoice series.');
  }

  const nextSeq = row.last_sequence_number + 1;
  if (nextSeq > MAX_INVOICE_SEQUENCE) {
    throw new AppError(
      409,
      'INVOICE_SERIES_EXHAUSTED',
      'Invoice sequence for this device and financial year has reached 999999.',
    );
  }

  const invoiceNumber = formatInvoiceNumber(row.prefix, nextSeq);

  await tx.invoiceSeries.update({
    where: { id: row.id },
    data: { lastSequenceNumber: nextSeq },
  });

  return { invoiceSeriesId: row.id, sequenceNumber: nextSeq, invoiceNumber };
}

async function resolveBillingDevice(
  tx: TxClient,
  cafeId: string,
  requestedDeviceId?: string,
  fallbackDeviceId?: string | null,
) {
  const chosenId = requestedDeviceId ?? fallbackDeviceId ?? null;
  if (chosenId) {
    const dev = await tx.device.findFirst({
      where: { id: chosenId, cafeId, status: 'ACTIVE' },
      select: { id: true, deviceCode: true },
    });
    if (dev) return dev;
    if (requestedDeviceId) {
      throw new AppError(404, 'NOT_FOUND', 'Active device not found in this cafe.');
    }
  }
  return ensureVirtualOnlineDevice(tx, cafeId);
}

export async function issueOrderInvoice(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  orderId: string,
  deviceId?: string,
) {
  return prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, auth.activeCafeId, orderId);
    if (order.tableSessionId !== null) {
      throw new AppError(
        409,
        'USE_TABLE_SESSION_BILLING',
        'Dine-in orders share one consolidated invoice per table session.',
      );
    }

    if (order.invoices.length > 0) {
      return {
        statusCode: 200 as const,
        data: { invoice: serializeInvoice(order.invoices[0]!), replayed: true },
      };
    }

    if (isTerminalVoidOrderStatus(order.orderStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot issue invoice for an order in status ${order.orderStatus}.`,
      );
    }
    if (order.orderStatus === 'PENDING_ACK' || order.orderStatus === 'PENDING_ACCEPTANCE') {
      throw new AppError(
        409,
        'ORDER_NOT_ACCEPTED',
        `Cannot issue invoice before order is accepted (current status: ${order.orderStatus}).`,
      );
    }

    const cafe = await tx.cafe.findUniqueOrThrow({
      where: { id: auth.activeCafeId },
      select: { invoiceCafeCode: true, gstin: true, timezone: true },
    });
    const device = await resolveBillingDevice(tx, auth.activeCafeId, deviceId, order.originDeviceId);
    const now = new Date();
    const financialYear = getIndianFinancialYear(now, cafe.timezone);

    const seriesAlloc = await allocateNextInvoiceNumberInTx(tx, {
      cafeId: auth.activeCafeId,
      invoiceCafeCode: cafe.invoiceCafeCode,
      deviceId: device.id,
      deviceCode: device.deviceCode,
      financialYear,
    });

    const cgstPaise = order.items.reduce((sum, i) => sum + i.cgstPaiseSnapshot, 0);
    const sgstPaise = order.items.reduce((sum, i) => sum + i.sgstPaiseSnapshot, 0);
    const taxableAmountPaise =
      order.taxPricingModeSnapshot === 'EXCLUSIVE'
        ? Math.max(0, order.subtotalPaise - order.discountPaise)
        : Math.max(0, order.subtotalPaise - order.discountPaise - (cgstPaise + sgstPaise));

    const invoice = await tx.invoice.create({
      data: {
        cafeId: auth.activeCafeId,
        orderId: order.id,
        tableSessionId: null,
        invoiceSeriesId: seriesAlloc.invoiceSeriesId,
        deviceId: device.id,
        gstin: cafe.gstin,
        financialYear,
        sequenceNumber: seriesAlloc.sequenceNumber,
        invoiceNumber: seriesAlloc.invoiceNumber,
        taxableAmountPaise,
        discountPaise: order.discountPaise,
        cgstPaise,
        sgstPaise,
        totalPaise: order.totalPaise,
        issuedAt: now,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      deviceId: device.id,
      action: 'invoice.issued',
      entityType: 'invoice',
      entityId: invoice.id,
      metadata: {
        orderId: order.id,
        invoiceNumber: invoice.invoiceNumber,
        totalPaise: invoice.totalPaise,
      },
    });

    return {
      statusCode: 201 as const,
      data: { invoice: serializeInvoice(invoice), replayed: false },
    };
  });
}

export async function issueTableSessionInvoice(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  sessionId: string,
  deviceId?: string,
) {
  return prisma.$transaction(async (tx) => {
    const session = await lockTableSession(tx, auth.activeCafeId, sessionId);
    if (session.invoices.length > 0) {
      return {
        statusCode: 200 as const,
        data: { invoice: serializeInvoice(session.invoices[0]!), replayed: true },
      };
    }

    const totals = computeTableSessionTotals(session);
    if (totals.activeOrders.length === 0) {
      throw new AppError(422, 'NO_BILLABLE_ORDERS', 'Table session has no billable orders.');
    }
    const hasUnaccepted = totals.activeOrders.some(
      (o) => o.orderStatus === 'PENDING_ACK' || o.orderStatus === 'PENDING_ACCEPTANCE',
    );
    if (hasUnaccepted) {
      throw new AppError(
        409,
        'ORDER_NOT_ACCEPTED',
        'Cannot issue table session invoice while orders are pending acknowledgement or acceptance.',
      );
    }

    const cafe = await tx.cafe.findUniqueOrThrow({
      where: { id: auth.activeCafeId },
      select: { invoiceCafeCode: true, gstin: true, timezone: true },
    });
    const device = await resolveBillingDevice(tx, auth.activeCafeId, deviceId, null);
    const now = new Date();
    const financialYear = getIndianFinancialYear(now, cafe.timezone);

    const seriesAlloc = await allocateNextInvoiceNumberInTx(tx, {
      cafeId: auth.activeCafeId,
      invoiceCafeCode: cafe.invoiceCafeCode,
      deviceId: device.id,
      deviceCode: device.deviceCode,
      financialYear,
    });

    const invoice = await tx.invoice.create({
      data: {
        cafeId: auth.activeCafeId,
        orderId: null,
        tableSessionId: session.id,
        invoiceSeriesId: seriesAlloc.invoiceSeriesId,
        deviceId: device.id,
        gstin: cafe.gstin,
        financialYear,
        sequenceNumber: seriesAlloc.sequenceNumber,
        invoiceNumber: seriesAlloc.invoiceNumber,
        taxableAmountPaise: totals.taxableAmountPaise,
        discountPaise: totals.discountPaise,
        cgstPaise: totals.cgstPaise,
        sgstPaise: totals.sgstPaise,
        totalPaise: totals.totalPaise,
        issuedAt: now,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      deviceId: device.id,
      action: 'invoice.session_issued',
      entityType: 'invoice',
      entityId: invoice.id,
      metadata: {
        tableSessionId: session.id,
        invoiceNumber: invoice.invoiceNumber,
        orderCount: totals.activeOrders.length,
        totalPaise: invoice.totalPaise,
      },
    });

    return {
      statusCode: 201 as const,
      data: { invoice: serializeInvoice(invoice), replayed: false },
    };
  });
}

// ---------------------------------------------------------------------------
// 4. UPI QR Payload (Staff OR owning Customer)
// ---------------------------------------------------------------------------

export async function getOrderUpiQr(
  prisma: PrismaClient,
  caller: { staffAuth?: StaffAuthContext; customerAuth?: CustomerAuthContext },
  orderId: string,
) {
  const cafeId = caller.staffAuth?.activeCafeId ?? caller.customerAuth?.cafeId;
  if (!cafeId) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  }

  const order = await prisma.order.findFirst({
    where: {
      id: orderId,
      cafeId,
      ...(caller.staffAuth ? {} : { customerId: caller.customerAuth!.customerId }),
    },
    select: { id: true, orderNumber: true, totalPaise: true, tableSessionId: true },
  });
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found.');
  }
  if (order.tableSessionId !== null) {
    throw new AppError(
      409,
      'USE_TABLE_SESSION_BILLING',
      'Use the table session UPI QR endpoint for dine-in orders.',
    );
  }

  const settings = await prisma.cafeSettings.findUnique({ where: { cafeId } });
  if (!settings?.upiId) {
    throw new AppError(422, 'UPI_NOT_CONFIGURED', 'This cafe has not configured a UPI ID yet.');
  }

  const payState = await prisma.$transaction((tx) =>
    loadPaymentsAndRefundSum(tx, cafeId, { orderId: order.id }),
  );
  const remainingPaise = Math.max(
    0,
    order.totalPaise - payState.paidSumPaise - payState.waivedSumPaise,
  );

  return {
    orderId: order.id,
    upiId: settings.upiId,
    upiPayeeName: settings.upiPayeeName,
    amountPaise: remainingPaise,
    amountRupees: formatPaiseAsRupees(remainingPaise),
    qrPayload: buildUpiQrPayload({
      upiId: settings.upiId,
      upiPayeeName: settings.upiPayeeName,
      amountPaise: remainingPaise,
      note: `Order ${order.orderNumber}`,
    }),
  };
}

export async function getTableSessionUpiQr(
  prisma: PrismaClient,
  caller: { staffAuth?: StaffAuthContext; customerAuth?: CustomerAuthContext },
  sessionId: string,
) {
  const cafeId = caller.staffAuth?.activeCafeId ?? caller.customerAuth?.cafeId;
  if (!cafeId) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  }

  const session = await prisma.tableSession.findFirst({
    where: {
      id: sessionId,
      cafeId,
      ...(caller.staffAuth
        ? {}
        : { orders: { some: { cafeId, customerId: caller.customerAuth!.customerId } } }),
    },
    include: {
      table: { select: { tableLabel: true } },
      orders: { include: { items: true } },
    },
  });
  if (!session) {
    throw new AppError(404, 'NOT_FOUND', 'Table session not found.');
  }

  const settings = await prisma.cafeSettings.findUnique({ where: { cafeId } });
  if (!settings?.upiId) {
    throw new AppError(422, 'UPI_NOT_CONFIGURED', 'This cafe has not configured a UPI ID yet.');
  }

  const totals = computeTableSessionTotals(session);
  const payState = await prisma.$transaction((tx) =>
    loadPaymentsAndRefundSum(tx, cafeId, { tableSessionId: session.id }),
  );
  const remainingPaise = Math.max(
    0,
    totals.totalPaise - payState.paidSumPaise - payState.waivedSumPaise,
  );

  return {
    tableSessionId: session.id,
    tableLabel: session.table.tableLabel,
    upiId: settings.upiId,
    upiPayeeName: settings.upiPayeeName,
    amountPaise: remainingPaise,
    amountRupees: formatPaiseAsRupees(remainingPaise),
    qrPayload: buildUpiQrPayload({
      upiId: settings.upiId,
      upiPayeeName: settings.upiPayeeName,
      amountPaise: remainingPaise,
      note: `Table ${session.table.tableLabel}`,
    }),
  };
}

// ---------------------------------------------------------------------------
// 5. Day-End Closing Reconciliation
// ---------------------------------------------------------------------------

async function computeDayEndFigures(
  tx: TxClient,
  cafeId: string,
  businessDateStr: string,
  businessDate: Date,
  timezone: string,
  unsyncedBillsReportedCount: number,
) {
  const { startUtc, endUtc } = getLocalDayUtcBounds(businessDateStr, timezone);

  const [
    paidPayments,
    refunds,
    waivedPayments,
    completedOrders,
    unacknowledgedMismatchCount,
    unclosedOrdersCount,
    unsettledSessionsCount,
    existingClosing,
  ] = await Promise.all([
    tx.payment.findMany({
      where: {
        cafeId,
        status: 'PAID',
        createdAt: { gte: startUtc, lt: endUtc },
      },
      select: { method: true, amountPaise: true },
    }),
    tx.refund.findMany({
      where: {
        cafeId,
        refundedAt: { gte: startUtc, lt: endUtc },
      },
      select: { method: true, amountPaise: true },
    }),
    tx.payment.findMany({
      where: {
        cafeId,
        status: 'WAIVED',
        createdAt: { gte: startUtc, lt: endUtc },
      },
      select: { amountPaise: true },
    }),
    tx.order.findMany({
      where: {
        cafeId,
        businessDate,
        orderStatus: 'COMPLETED',
      },
      select: {
        id: true,
        tableSessionId: true,
        totalPaise: true,
        taxTotalPaise: true,
      },
    }),
    tx.priceMismatchFlag.count({
      where: { cafeId, acknowledgedAt: null },
    }),
    tx.order.count({
      where: {
        cafeId,
        businessDate,
        orderStatus: { in: [...OPEN_ORDER_STATUSES] },
      },
    }),
    tx.tableSession.count({
      where: {
        cafeId,
        OR: [
          { closedAt: null },
          { paymentStatus: { in: ['UNPAID', 'PARTIALLY_PAID', 'PENDING_VERIFICATION', 'FAILED'] } },
        ],
      },
    }),
    tx.dayEndClosing.findUnique({
      where: { cafeId_businessDate: { cafeId, businessDate } },
    }),
  ]);

  const cashPaid = paidPayments
    .filter((p) => p.method === 'CASH')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const upiPaid = paidPayments
    .filter((p) => p.method === 'UPI')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const cashRefunded = refunds
    .filter((r) => r.method === 'CASH')
    .reduce((sum, r) => sum + r.amountPaise, 0);
  const upiRefunded = refunds
    .filter((r) => r.method === 'UPI')
    .reduce((sum, r) => sum + r.amountPaise, 0);

  const expectedCashPaise = cashPaid - cashRefunded;
  const expectedUpiPaise = upiPaid - upiRefunded;
  const totalRefundsPaise = cashRefunded + upiRefunded;
  const totalWaivedPaise = waivedPayments.reduce((sum, p) => sum + p.amountPaise, 0);
  const standaloneCompleted = completedOrders.filter((o) => o.tableSessionId === null);
  let totalSalesPaise = standaloneCompleted.reduce((sum, o) => sum + BigInt(o.totalPaise), 0n);
  let totalTaxPaise = standaloneCompleted.reduce((sum, o) => sum + BigInt(o.taxTotalPaise), 0n);

  const sessionIds = [
    ...new Set(
      completedOrders.map((o) => o.tableSessionId).filter((id): id is string => id !== null),
    ),
  ];
  if (sessionIds.length > 0) {
    const completedIdsSet = new Set(completedOrders.map((o) => o.id));
    const sessions = await tx.tableSession.findMany({
      where: { cafeId, id: { in: sessionIds } },
      include: { orders: { include: { items: true } } },
    });
    for (const s of sessions) {
      const completedInSession = s.orders.filter((o) => completedIdsSet.has(o.id));
      if (completedInSession.length === 0) continue;
      const completedSubtotal = completedInSession.reduce(
        (sum, o) =>
          sum +
          o.items.reduce(
            (isum, i) => isum + (i.unitPricePaiseSnapshot + i.modifiersTotalPaise) * i.quantity,
            0,
          ),
        0,
      );
      const effectiveDiscountValue =
        s.discountType === 'FLAT_PAISE'
          ? Math.min(s.discountValue ?? 0, completedSubtotal)
          : (s.discountValue ?? 0);
      const totals = computeTableSessionTotals({
        discountType: s.discountType,
        discountValue: effectiveDiscountValue,
        orders: completedInSession,
      });
      totalSalesPaise += BigInt(totals.totalPaise);
      totalTaxPaise += BigInt(totals.taxTotalPaise);
    }
  }

  return {
    businessDate: businessDateStr,
    status: existingClosing?.status ?? 'OPEN',
    expectedCashPaise,
    countedCashPaise: existingClosing?.countedCashPaise ?? null,
    cashVariancePaise: existingClosing?.cashVariancePaise ?? null,
    expectedUpiPaise,
    totalSalesPaise: totalSalesPaise.toString(),
    totalTaxPaise: totalTaxPaise.toString(),
    totalSalesPaiseBigInt: totalSalesPaise,
    totalTaxPaiseBigInt: totalTaxPaise,
    totalRefundsPaise,
    totalWaivedPaise,
    unsyncedBillsReportedCount,
    unacknowledgedMismatchCount,
    unclosedOrdersCount,
    unsettledSessionsCount,
    overrideReason: existingClosing?.overrideReason ?? null,
    closedByUserId: existingClosing?.closedByUserId ?? null,
    closedAt: existingClosing?.closedAt?.toISOString() ?? null,
    notes: existingClosing?.notes ?? null,
    canCloseWithoutOverride: unsyncedBillsReportedCount === 0 && unacknowledgedMismatchCount === 0,
  };
}

export async function getDayEndPreview(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  businessDateStr: string,
  unsyncedBillsReportedCount = 0,
) {
  const businessDate = parseBusinessDate(businessDateStr);
  return prisma.$transaction(async (tx) => {
    const cafe = await tx.cafe.findUniqueOrThrow({
      where: { id: auth.activeCafeId },
      select: { timezone: true },
    });
    const figures = await computeDayEndFigures(
      tx,
      auth.activeCafeId,
      businessDateStr,
      businessDate,
      cafe.timezone,
      unsyncedBillsReportedCount,
    );
    const { totalSalesPaiseBigInt: _s, totalTaxPaiseBigInt: _t, ...rest } = figures;
    return rest;
  });
}

export async function closeDayEnd(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  businessDateStr: string,
  input: {
    countedCashPaise: number;
    unsyncedBillsReportedCount?: number;
    overrideReason?: string | null | undefined;
    notes?: string | null | undefined;
  },
) {
  const businessDate = parseBusinessDate(businessDateStr);
  const unsyncedCount = input.unsyncedBillsReportedCount ?? 0;
  const overrideReason = input.overrideReason?.trim() || null;

  return prisma.$transaction(async (tx) => {
    // Serialize day-end closes per cafe
    await tx.$queryRaw`SELECT id FROM cafes WHERE id = ${auth.activeCafeId}::uuid FOR UPDATE`;

    const existing = await tx.dayEndClosing.findUnique({
      where: { cafeId_businessDate: { cafeId: auth.activeCafeId, businessDate } },
    });
    if (existing && existing.status === 'CLOSED') {
      throw new AppError(
        409,
        'DAY_END_ALREADY_CLOSED',
        `Day-end closing for ${businessDateStr} is already closed.`,
      );
    }

    const cafe = await tx.cafe.findUniqueOrThrow({
      where: { id: auth.activeCafeId },
      select: { timezone: true },
    });
    const figures = await computeDayEndFigures(
      tx,
      auth.activeCafeId,
      businessDateStr,
      businessDate,
      cafe.timezone,
      unsyncedCount,
    );

    if (
      (figures.unacknowledgedMismatchCount > 0 || unsyncedCount > 0) &&
      !overrideReason
    ) {
      throw new AppError(
        409,
        'DAY_END_BLOCKED',
        'Cannot close day-end with unsynced bills or unacknowledged mismatches without an overrideReason.',
        {
          unsyncedBillsReportedCount: unsyncedCount,
          unacknowledgedMismatchCount: figures.unacknowledgedMismatchCount,
        },
      );
    }

    const now = new Date();
    const cashVariancePaise = input.countedCashPaise - figures.expectedCashPaise;
    const saved = await tx.dayEndClosing.upsert({
      where: { cafeId_businessDate: { cafeId: auth.activeCafeId, businessDate } },
      update: {
        status: 'CLOSED',
        expectedCashPaise: figures.expectedCashPaise,
        countedCashPaise: input.countedCashPaise,
        cashVariancePaise,
        expectedUpiPaise: figures.expectedUpiPaise,
        totalSalesPaise: figures.totalSalesPaiseBigInt,
        totalTaxPaise: figures.totalTaxPaiseBigInt,
        totalRefundsPaise: figures.totalRefundsPaise,
        totalWaivedPaise: figures.totalWaivedPaise,
        unsyncedBillsReportedCount: unsyncedCount,
        unacknowledgedMismatchCount: figures.unacknowledgedMismatchCount,
        unclosedOrdersCount: figures.unclosedOrdersCount,
        unsettledSessionsCount: figures.unsettledSessionsCount,
        overrideReason,
        closedByUserId: auth.userId,
        closedAt: now,
        notes: input.notes?.trim() || null,
      },
      create: {
        cafeId: auth.activeCafeId,
        businessDate,
        status: 'CLOSED',
        expectedCashPaise: figures.expectedCashPaise,
        countedCashPaise: input.countedCashPaise,
        cashVariancePaise,
        expectedUpiPaise: figures.expectedUpiPaise,
        totalSalesPaise: figures.totalSalesPaiseBigInt,
        totalTaxPaise: figures.totalTaxPaiseBigInt,
        totalRefundsPaise: figures.totalRefundsPaise,
        totalWaivedPaise: figures.totalWaivedPaise,
        unsyncedBillsReportedCount: unsyncedCount,
        unacknowledgedMismatchCount: figures.unacknowledgedMismatchCount,
        unclosedOrdersCount: figures.unclosedOrdersCount,
        unsettledSessionsCount: figures.unsettledSessionsCount,
        overrideReason,
        closedByUserId: auth.userId,
        closedAt: now,
        notes: input.notes?.trim() || null,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'day_end.closed',
      entityType: 'day_end_closing',
      entityId: saved.id,
      reason: overrideReason,
      metadata: {
        businessDate: businessDateStr,
        expectedCashPaise: saved.expectedCashPaise,
        countedCashPaise: saved.countedCashPaise,
        cashVariancePaise: saved.cashVariancePaise,
        unsyncedBillsReportedCount: saved.unsyncedBillsReportedCount,
        unacknowledgedMismatchCount: saved.unacknowledgedMismatchCount,
        unsettledSessionsCount: saved.unsettledSessionsCount,
      },
    });

    return {
      id: saved.id,
      businessDate: businessDateStr,
      status: saved.status,
      expectedCashPaise: saved.expectedCashPaise,
      countedCashPaise: saved.countedCashPaise,
      cashVariancePaise: saved.cashVariancePaise,
      expectedUpiPaise: saved.expectedUpiPaise,
      totalSalesPaise: saved.totalSalesPaise.toString(),
      totalTaxPaise: saved.totalTaxPaise.toString(),
      totalRefundsPaise: saved.totalRefundsPaise,
      totalWaivedPaise: saved.totalWaivedPaise,
      unsyncedBillsReportedCount: saved.unsyncedBillsReportedCount,
      unacknowledgedMismatchCount: saved.unacknowledgedMismatchCount,
      unclosedOrdersCount: saved.unclosedOrdersCount,
      unsettledSessionsCount: saved.unsettledSessionsCount,
      overrideReason: saved.overrideReason,
      closedByUserId: saved.closedByUserId,
      closedAt: saved.closedAt?.toISOString() ?? null,
      notes: saved.notes,
    };
  });
}

// ---------------------------------------------------------------------------
// 6. Staff Table Sessions List (find open & closed unpaid table bills!)
// ---------------------------------------------------------------------------

export async function listTableSessions(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  options: { unpaidOnly?: boolean } = {},
) {
  const unpaidStatuses: PaymentStatus[] = [
    'UNPAID',
    'PARTIALLY_PAID',
    'PENDING_VERIFICATION',
    'FAILED',
    'REFUND_PENDING',
  ];
  const sessions = await prisma.tableSession.findMany({
    where: {
      cafeId: auth.activeCafeId,
      ...(options.unpaidOnly ? { paymentStatus: { in: unpaidStatuses } } : {}),
    },
    include: {
      table: { select: { tableLabel: true } },
      orders: {
        include: { items: true },
        orderBy: { createdAt: 'asc' },
      },
      payments: {
        include: { refunds: true },
        orderBy: { createdAt: 'asc' },
      },
      invoices: {
        select: {
          id: true,
          invoiceNumber: true,
          totalPaise: true,
          issuedAt: true,
        },
        take: 1,
      },
    },
    orderBy: [{ closedAt: 'asc' }, { lastActivityAt: 'desc' }],
    take: 100,
  });

  return sessions.map((s) => {
    const activeOrders = s.orders.filter(
      (o) => !(ACTIVE_ORDER_EXCLUDE as readonly string[]).includes(o.orderStatus),
    );
    const subtotalPaise = activeOrders.reduce(
      (sum, o) =>
        sum +
        o.items.reduce(
          (isum, i) => isum + (i.unitPricePaiseSnapshot + i.modifiersTotalPaise) * i.quantity,
          0,
        ),
      0,
    );
    const effectiveDiscVal =
      s.discountType === 'FLAT_PAISE'
        ? Math.min(s.discountValue ?? 0, subtotalPaise)
        : (s.discountValue ?? 0);
    const totals = computeTableSessionTotals({
      discountType: s.discountType,
      discountValue: effectiveDiscVal,
      orders: activeOrders,
    });
    const paidPaise = s.payments
      .filter((p) => p.status === 'PAID')
      .reduce((sum, p) => sum + p.amountPaise, 0);
    const waivedPaise = s.payments
      .filter((p) => p.status === 'WAIVED')
      .reduce((sum, p) => sum + p.amountPaise, 0);
    const remainingPaise = Math.max(0, totals.totalPaise - paidPaise - waivedPaise);
    const inv = s.invoices[0] ?? null;

    return {
      id: s.id,
      tableId: s.tableId,
      tableLabel: s.table.tableLabel,
      openedAt: s.openedAt.toISOString(),
      lastActivityAt: s.lastActivityAt.toISOString(),
      closedAt: s.closedAt?.toISOString() ?? null,
      closedReason: s.closedReason,
      paymentStatus: s.paymentStatus,
      discountType: s.discountType,
      discountValue: s.discountValue,
      discountPaise: totals.discountPaise,
      discountReason: s.discountReason,
      subtotalPaise: totals.subtotalPaise,
      taxTotalPaise: totals.taxTotalPaise,
      totalPaise: totals.totalPaise,
      paidPaise,
      waivedPaise,
      remainingPaise,
      orderCount: activeOrders.length,
      orders: activeOrders.map((o) => ({
        orderId: o.id,
        orderNumber: o.orderNumber,
        orderStatus: o.orderStatus,
        totalPaise: o.totalPaise,
      })),
      invoice: inv
        ? {
            id: inv.id,
            invoiceNumber: inv.invoiceNumber,
            totalPaise: inv.totalPaise,
            issuedAt: inv.issuedAt.toISOString(),
          }
        : null,
    };
  });
}
