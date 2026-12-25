import type { OrderChannel, OrderStatus } from '@prisma/client';
import { AppError } from '../../shared/types.js';

// Note: QUEUED intentionally does NOT exist per founder decision D-08.
// Accepted orders due now enter PREPARING directly (staff label: "Make now").
export const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'EXPIRED',
  'REJECTED',
  'CANCELLED',
  'COMPLETED',
]);

export const CUSTOMER_CANCELLABLE_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'PENDING_ACK',
  'PENDING_ACCEPTANCE',
  'NOT_YET',
]);

export const ALLOWED_ORDER_TRANSITIONS: Readonly<Record<OrderStatus, ReadonlySet<OrderStatus>>> = {
  PENDING_ACK: new Set<OrderStatus>([
    'PENDING_ACCEPTANCE',
    'NOT_YET',
    'PREPARING',
    'EXPIRED',
    'CANCELLED',
  ]),
  PENDING_ACCEPTANCE: new Set<OrderStatus>(['NOT_YET', 'PREPARING', 'REJECTED', 'EXPIRED', 'CANCELLED']),
  NOT_YET: new Set<OrderStatus>(['PREPARING', 'CANCELLED']),
  PREPARING: new Set<OrderStatus>(['READY', 'CANCELLED']),
  READY: new Set<OrderStatus>(['OUT_FOR_DELIVERY', 'COMPLETED', 'CANCELLED']),
  OUT_FOR_DELIVERY: new Set<OrderStatus>(['COMPLETED', 'CANCELLED']),
  EXPIRED: new Set<OrderStatus>([]),
  REJECTED: new Set<OrderStatus>([]),
  CANCELLED: new Set<OrderStatus>([]),
  COMPLETED: new Set<OrderStatus>([]),
};

export function isTerminalOrderStatus(status: OrderStatus): boolean {
  return TERMINAL_ORDER_STATUSES.has(status);
}

export function isCustomerCancellable(status: OrderStatus): boolean {
  return CUSTOMER_CANCELLABLE_STATUSES.has(status);
}

export function assertTransitionAllowed(
  from: OrderStatus,
  to: OrderStatus,
  channel?: OrderChannel,
): void {
  const allowed = ALLOWED_ORDER_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from ${from} to ${to}.`,
    );
  }
  if (to === 'OUT_FOR_DELIVERY' && channel && channel !== 'DELIVERY') {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      'Only delivery orders can move to OUT_FOR_DELIVERY.',
    );
  }
  if (from === 'READY' && to === 'COMPLETED' && channel === 'DELIVERY') {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      'Delivery orders must move to OUT_FOR_DELIVERY before COMPLETED.',
    );
  }
}

export function resolvePostAckStatus(input: {
  channel: OrderChannel;
  isFirstTimeOrder: boolean;
  isSuspiciousFlagged: boolean;
  scheduledPrepAt: Date | null;
  now: Date;
}): OrderStatus {
  // BR-04 & BR-05: First-time customer online orders, ALL delivery orders, and suspicious orders require acceptance.
  if (
    input.channel === 'DELIVERY' ||
    input.isFirstTimeOrder ||
    input.isSuspiciousFlagged
  ) {
    return 'PENDING_ACCEPTANCE';
  }
  return resolveAcceptedStatus(input.scheduledPrepAt, input.now);
}

export function resolveAcceptedStatus(scheduledPrepAt: Date | null, now: Date): OrderStatus {
  if (scheduledPrepAt && scheduledPrepAt > now) {
    return 'NOT_YET';
  }
  return 'PREPARING';
}
