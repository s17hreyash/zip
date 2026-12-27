import type {
  DiscountType,
  OrderStatus,
  PaymentStatus,
  StaffRole,
  TaxPricingMode,
} from '@prisma/client';
import { AppError } from '../../shared/types.js';

const TERMINAL_VOID_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'CANCELLED',
  'REJECTED',
  'EXPIRED',
]);

export function isTerminalVoidOrderStatus(status: OrderStatus): boolean {
  return TERMINAL_VOID_STATUSES.has(status);
}

/**
 * Exact derived payment_status rule per DATABASE_SCHEMA.md §4.5 (integer paise only).
 */
export function derivePaymentStatus(input: {
  targetTotalPaise: number;
  isTerminalVoid: boolean;
  payments: Array<{ status: PaymentStatus; amountPaise: number }>;
  refundedSumPaise: number;
}): PaymentStatus {
  const { targetTotalPaise, isTerminalVoid, payments, refundedSumPaise } = input;
  const paidSum = payments
    .filter((p) => p.status === 'PAID')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const waivedSum = payments
    .filter((p) => p.status === 'WAIVED')
    .reduce((sum, p) => sum + p.amountPaise, 0);

  if (payments.some((p) => p.status === 'REFUND_PENDING')) {
    return 'REFUND_PENDING';
  }
  if (paidSum > 0 && refundedSumPaise >= paidSum) {
    return 'REFUNDED';
  }
  // If an order was cancelled/rejected/expired after money was collected, keep refund visible!
  if (isTerminalVoid && paidSum > refundedSumPaise) {
    return 'REFUND_PENDING';
  }
  if (isTerminalVoid && paidSum === 0 && waivedSum === 0) {
    const hasPending = payments.some((p) => p.status === 'PENDING_VERIFICATION');
    if (hasPending) return 'PENDING_VERIFICATION';
    return 'VOIDED';
  }
  if (paidSum >= targetTotalPaise) {
    return 'PAID';
  }
  if (paidSum + waivedSum >= targetTotalPaise && waivedSum > 0) {
    return 'WAIVED';
  }
  if (paidSum > 0 && paidSum < targetTotalPaise) {
    return 'PARTIALLY_PAID';
  }
  if (payments.some((p) => p.status === 'PENDING_VERIFICATION')) {
    return 'PENDING_VERIFICATION';
  }
  if (payments.some((p) => p.status === 'FAILED')) {
    return 'FAILED';
  }
  return 'UNPAID';
}

function splitGstPaise(taxPaise: number): { cgst: number; sgst: number } {
  const cgst = Math.floor(taxPaise / 2);
  return { cgst, sgst: taxPaise - cgst };
}

export interface DiscountableLineInput {
  id: string;
  unitPricePaiseSnapshot: number;
  modifiersTotalPaise: number;
  quantity: number;
  removedQuantity?: number;
  taxRateBpsSnapshot: number;
}

export interface RecomputedLineResult {
  id: string;
  lineDiscountPaise: number;
  taxableAmountPaise: number;
  cgstPaiseSnapshot: number;
  sgstPaiseSnapshot: number;
  lineTotalPaise: number;
}

export interface DiscountCalculationResult {
  discountPaise: number;
  taxableAmountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  taxTotalPaise: number;
  totalPaise: number;
  lines: RecomputedLineResult[];
}

/**
 * Pure integer-paise pre-GST proportional discount allocation.
 *
 * ASSUMPTION PENDING ACCOUNTANT CONFIRMATION (OQ-06):
 * - Order/session discounts reduce the taxable value proportionally across line items BEFORE GST.
 * - Tax split uses floor(tax / 2) for CGST and remainder for SGST per line.
 */
export function allocateDiscountAcrossLines(input: {
  lines: DiscountableLineInput[];
  deliveryFeePaise: number;
  taxPricingMode: TaxPricingMode;
  discountType: DiscountType | null;
  discountValue: number;
}): DiscountCalculationResult {
  const lineBases = input.lines.map(
    (l) => (l.unitPricePaiseSnapshot + l.modifiersTotalPaise) * Math.max(0, l.quantity - (l.removedQuantity ?? 0)),
  );
  const subtotalPaise = lineBases.reduce((sum, b) => sum + b, 0);

  let discountPaise = 0;
  if (input.discountType === 'FLAT_PAISE') {
    if (input.discountValue < 0 || !Number.isInteger(input.discountValue)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Discount value must be a non-negative integer.');
    }
    if (input.discountValue > subtotalPaise) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Discount cannot exceed the subtotal.');
    }
    discountPaise = input.discountValue;
  } else if (input.discountType === 'PERCENT_BPS') {
    if (input.discountValue < 0 || input.discountValue > 10000 || !Number.isInteger(input.discountValue)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Percent discount must be between 0 and 10000 bps.');
    }
    discountPaise = Math.round((subtotalPaise * input.discountValue) / 10000);
    if (discountPaise > subtotalPaise) discountPaise = subtotalPaise;
  }

  // Largest-remainder integer allocation so sum(lineDiscounts) === discountPaise exactly.
  const lineDiscounts = new Array<number>(input.lines.length).fill(0);
  if (discountPaise > 0 && subtotalPaise > 0) {
    let assigned = 0;
    const remainders: Array<{ index: number; rem: bigint }> = [];
    const totalDisc = BigInt(discountPaise);
    const totalSub = BigInt(subtotalPaise);
    for (let i = 0; i < lineBases.length; i++) {
      const base = BigInt(lineBases[i]!);
      const numerator = totalDisc * base;
      const floorVal = Number(numerator / totalSub);
      const rem = numerator % totalSub;
      lineDiscounts[i] = floorVal;
      assigned += floorVal;
      remainders.push({ index: i, rem });
    }
    remainders.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.index - b.index));
    let left = discountPaise - assigned;
    for (let r = 0; r < remainders.length && left > 0; r++) {
      const idx = remainders[r]!.index;
      if (lineDiscounts[idx]! < lineBases[idx]!) {
        lineDiscounts[idx] = lineDiscounts[idx]! + 1;
        left -= 1;
      }
    }
  }

  let totalTaxable = 0;
  let totalCgst = 0;
  let totalSgst = 0;
  let totalLinesPayable = 0;
  const computedLines: RecomputedLineResult[] = [];

  for (let i = 0; i < input.lines.length; i++) {
    const line = input.lines[i]!;
    const base = lineBases[i]!;
    const lineDisc = lineDiscounts[i]!;
    const netBase = base - lineDisc;
    const rateBps = line.taxRateBpsSnapshot;

    let taxPaise = 0;
    let taxableAmountPaise = netBase;
    let lineTotalPaise = netBase;

    if (rateBps > 0 && netBase > 0) {
      if (input.taxPricingMode === 'EXCLUSIVE') {
        taxPaise = Math.round((netBase * rateBps) / 10000);
        taxableAmountPaise = netBase;
        lineTotalPaise = netBase + taxPaise;
      } else {
        taxPaise = Math.round((netBase * rateBps) / (10000 + rateBps));
        taxableAmountPaise = netBase - taxPaise;
        lineTotalPaise = netBase;
      }
    }

    const { cgst, sgst } = splitGstPaise(taxPaise);
    totalTaxable += taxableAmountPaise;
    totalCgst += cgst;
    totalSgst += sgst;
    totalLinesPayable += lineTotalPaise;

    computedLines.push({
      id: line.id,
      lineDiscountPaise: lineDisc,
      taxableAmountPaise,
      cgstPaiseSnapshot: cgst,
      sgstPaiseSnapshot: sgst,
      lineTotalPaise,
    });
  }

  return {
    discountPaise,
    taxableAmountPaise: totalTaxable,
    cgstPaise: totalCgst,
    sgstPaise: totalSgst,
    taxTotalPaise: totalCgst + totalSgst,
    totalPaise: totalLinesPayable + input.deliveryFeePaise,
    lines: computedLines,
  };
}

/**
 * Enforces per-role discount caps from cafe_settings (SECURITY.md §2, PRD §6).
 */
export function assertDiscountAllowedForRole(input: {
  role: StaffRole;
  maxStaffDiscountBps: number;
  maxManagerDiscountBps: number;
  maxManagerDiscountPaise: number;
  baseSubtotalPaise: number;
  discountType: DiscountType | null;
  discountValue: number;
  discountPaise: number;
}): void {
  if (input.discountPaise === 0) return;

  if (input.role === 'OWNER') {
    return;
  }

  if (input.role === 'BARISTA_STAFF') {
    if (input.maxStaffDiscountBps <= 0) {
      throw new AppError(403, 'FORBIDDEN', 'Staff are not permitted to apply discounts.');
    }
    const maxPaise = Math.floor((input.baseSubtotalPaise * input.maxStaffDiscountBps) / 10000);
    if (
      (input.discountType === 'PERCENT_BPS' && input.discountValue > input.maxStaffDiscountBps) ||
      input.discountPaise > maxPaise
    ) {
      throw new AppError(403, 'FORBIDDEN', 'Discount exceeds staff discount limit.');
    }
    return;
  }

  // MANAGER: must satisfy BOTH % cap AND flat paise cap!
  const maxMgrPercentPaise = Math.floor(
    (input.baseSubtotalPaise * input.maxManagerDiscountBps) / 10000,
  );
  if (
    (input.discountType === 'PERCENT_BPS' && input.discountValue > input.maxManagerDiscountBps) ||
    input.discountPaise > maxMgrPercentPaise ||
    input.discountPaise > input.maxManagerDiscountPaise
  ) {
    throw new AppError(403, 'FORBIDDEN', 'Discount exceeds manager discount limit.');
  }
}
