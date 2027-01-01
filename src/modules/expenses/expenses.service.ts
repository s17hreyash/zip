import type { ExpensePaymentMethod, Prisma, PrismaClient } from '@prisma/client';
import { hashToken } from '../../shared/crypto.js';
import { AppError, type StaffAuthContext } from '../../shared/types.js';
import { writeAuditLog } from '../audit/audit.service.js';

export type ExpenseDbClient = PrismaClient | Prisma.TransactionClient;

function isUniqueConstraintError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'P2002');
}

function hashPayload(payload: Record<string, unknown>): string {
  return hashToken(JSON.stringify(payload));
}

export const DEFAULT_EXPENSE_CATEGORIES = [
  'Rent',
  'Utilities',
  'Raw materials',
  'Salary',
  'Other',
] as const;

function assertOwnerOrManager(auth: StaffAuthContext): void {
  if (auth.role !== 'OWNER' && auth.role !== 'MANAGER') {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Expenses and vendor bills are only available to Owners and Managers.',
    );
  }
}

function parseDateOnly(raw: string, fieldName: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} must use YYYY-MM-DD format.`);
  }
  const dt = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== raw) {
    throw new AppError(400, 'VALIDATION_ERROR', `Invalid calendar ${fieldName}.`);
  }
  return dt;
}

function assertDrawerRule(paymentMethod: ExpensePaymentMethod, fromCashDrawer: boolean): void {
  if (fromCashDrawer && paymentMethod !== 'CASH') {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Cash drawer flag is only allowed when payment method is CASH.',
    );
  }
}

function formatDateOnly(dt: Date): string {
  return dt.toISOString().slice(0, 10);
}

export async function ensureDefaultExpenseCategories(
  db: ExpenseDbClient,
  cafeId: string,
): Promise<void> {
  await db.expenseCategory.createMany({
    data: DEFAULT_EXPENSE_CATEGORIES.map((name) => ({
      cafeId,
      name,
      isDefault: true,
      isActive: true,
    })),
    skipDuplicates: true,
  });
}

// ---------------------------------------------------------------------------
// Shared Day-End & Dashboard Calculations (Single Source of Truth)
// ---------------------------------------------------------------------------

/**
 * Total cash taken from the counter drawer on a single business date
 * (ACTIVE expenses + ACTIVE vendor bill payments marked CASH + fromCashDrawer).
 */
export async function computeDrawerCashOutPaise(
  db: ExpenseDbClient,
  cafeId: string,
  businessDate: Date,
): Promise<number> {
  const [expAgg, payAgg] = await Promise.all([
    db.expense.aggregate({
      where: {
        cafeId,
        expenseDate: businessDate,
        status: 'ACTIVE',
        paymentMethod: 'CASH',
        fromCashDrawer: true,
      },
      _sum: { amountPaise: true },
    }),
    db.vendorBillPayment.aggregate({
      where: {
        cafeId,
        paidDate: businessDate,
        status: 'ACTIVE',
        paymentMethod: 'CASH',
        fromCashDrawer: true,
      },
      _sum: { amountPaise: true },
    }),
  ]);
  return (expAgg._sum.amountPaise ?? 0) + (payAgg._sum.amountPaise ?? 0);
}

/**
 * Authoritative expenses summary for a date or date range:
 * - Counts ACTIVE standalone `expenses` on `expenseDate`
 * - Counts ACTIVE `vendor_bills` ONCE on `billDate`
 * - NEVER counts `vendor_bill_payments` (prevents double counting!)
 * - Cancelled entries contribute 0
 */
export async function computeExpensesSummary(
  db: ExpenseDbClient,
  cafeId: string,
  dateFilter: Date | { gte: Date; lte: Date },
) {
  const [expenses, vendorBills] = await Promise.all([
    db.expense.findMany({
      where: { cafeId, status: 'ACTIVE', expenseDate: dateFilter },
      select: {
        amountPaise: true,
        categoryId: true,
        category: { select: { name: true } },
      },
    }),
    db.vendorBill.findMany({
      where: { cafeId, status: 'ACTIVE', billDate: dateFilter },
      select: {
        amountPaise: true,
        categoryId: true,
        category: { select: { name: true } },
      },
    }),
  ]);

  let totalBig = 0n;
  const byCat = new Map<string, { categoryId: string; name: string; amountPaise: bigint; count: number }>();
  const add = (categoryId: string, name: string, amountPaise: number) => {
    totalBig += BigInt(amountPaise);
    const prev = byCat.get(categoryId);
    if (prev) {
      prev.amountPaise += BigInt(amountPaise);
      prev.count += 1;
    } else {
      byCat.set(categoryId, { categoryId, name, amountPaise: BigInt(amountPaise), count: 1 });
    }
  };

  for (const e of expenses) add(e.categoryId, e.category.name, e.amountPaise);
  for (const b of vendorBills) add(b.categoryId, b.category.name, b.amountPaise);

  const byCategory = [...byCat.values()]
    .map((c) => ({
      categoryId: c.categoryId,
      name: c.name,
      amountPaise: Number(c.amountPaise),
      count: c.count,
    }))
    .sort((a, b) => b.amountPaise - a.amountPaise || a.name.localeCompare(b.name));

  return {
    hasExpenses: expenses.length + vendorBills.length > 0,
    totalExpensesPaiseBigInt: totalBig,
    totalExpensesPaise: Number(totalBig),
    expenseCount: expenses.length,
    vendorBillCount: vendorBills.length,
    byCategory,
  };
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

export async function listExpenseCategories(prisma: PrismaClient, auth: StaffAuthContext) {
  assertOwnerOrManager(auth);
  await ensureDefaultExpenseCategories(prisma, auth.activeCafeId);
  const rows = await prisma.expenseCategory.findMany({
    where: { cafeId: auth.activeCafeId, isActive: true },
    orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
  });
  return rows.map((c) => ({
    id: c.id,
    name: c.name,
    isDefault: c.isDefault,
  }));
}

export async function createExpenseCategory(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: { name: string },
) {
  assertOwnerOrManager(auth);
  const cleanName = input.name.trim();
  if (cleanName.length < 2 || cleanName.length > 60) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Category name must be 2–60 characters.');
  }
  await ensureDefaultExpenseCategories(prisma, auth.activeCafeId);
  const existing = await prisma.expenseCategory.findFirst({
    where: {
      cafeId: auth.activeCafeId,
      name: { equals: cleanName, mode: 'insensitive' },
    },
    select: { id: true },
  });
  if (existing) {
    throw new AppError(409, 'DUPLICATE_CATEGORY', 'An expense category with this name already exists.');
  }

  return prisma.$transaction(async (tx) => {
    const created = await tx.expenseCategory.create({
      data: {
        cafeId: auth.activeCafeId,
        name: cleanName,
        isDefault: false,
        isActive: true,
      },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'expense_category.created',
      entityType: 'expense_category',
      entityId: created.id,
      metadata: { name: created.name },
    });
    return { id: created.id, name: created.name, isDefault: created.isDefault };
  });
}

// ---------------------------------------------------------------------------
// Standalone Expenses
// ---------------------------------------------------------------------------

function serializeExpense(e: {
  id: string;
  categoryId: string;
  category: { name: string };
  expenseDate: Date;
  amountPaise: number;
  paymentMethod: ExpensePaymentMethod;
  fromCashDrawer: boolean;
  note: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  cancelReason: string | null;
  cancelledAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: e.id,
    categoryId: e.categoryId,
    categoryName: e.category.name,
    expenseDate: formatDateOnly(e.expenseDate),
    amountPaise: e.amountPaise,
    paymentMethod: e.paymentMethod,
    fromCashDrawer: e.fromCashDrawer,
    note: e.note,
    status: e.status,
    cancelReason: e.cancelReason,
    cancelledAt: e.cancelledAt?.toISOString() ?? null,
    createdAt: e.createdAt.toISOString(),
  };
}

export async function listExpenses(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  opts: { from?: string; to?: string; includeCancelled?: boolean },
) {
  assertOwnerOrManager(auth);
  const dateFilter: Prisma.DateTimeFilter = {};
  if (opts.from) dateFilter.gte = parseDateOnly(opts.from, 'from');
  if (opts.to) dateFilter.lte = parseDateOnly(opts.to, 'to');

  const rows = await prisma.expense.findMany({
    where: {
      cafeId: auth.activeCafeId,
      ...(opts.from || opts.to ? { expenseDate: dateFilter } : {}),
      ...(opts.includeCancelled ? {} : { status: 'ACTIVE' }),
    },
    include: { category: { select: { name: true } } },
    orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
    take: 500,
  });
  return rows.map(serializeExpense);
}

export async function createExpense(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: {
    idempotencyKey: string;
    categoryId: string;
    expenseDate: string;
    amountPaise: number;
    paymentMethod: ExpensePaymentMethod;
    fromCashDrawer?: boolean | undefined;
    note?: string | undefined;
  },
) {
  assertOwnerOrManager(auth);
  const fromCashDrawer = Boolean(input.fromCashDrawer);
  assertDrawerRule(input.paymentMethod, fromCashDrawer);
  const expenseDate = parseDateOnly(input.expenseDate, 'expenseDate');
  const note = input.note?.trim() || null;
  const requestHash = hashPayload({
    kind: 'expense',
    categoryId: input.categoryId,
    expenseDate: input.expenseDate,
    amountPaise: input.amountPaise,
    paymentMethod: input.paymentMethod,
    fromCashDrawer,
    note,
  });

  const replayOrConflict = async () => {
    const existing = await prisma.expense.findFirst({
      where: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
      include: { category: { select: { name: true } } },
    });
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This Idempotency-Key was already used for a different expense.',
      );
    }
    return { statusCode: 200 as const, data: { ...serializeExpense(existing), replayed: true } };
  };

  const pre = await replayOrConflict();
  if (pre) return pre;

  try {
    return await prisma.$transaction(async (tx) => {
      const cat = await tx.expenseCategory.findFirst({
        where: { id: input.categoryId, cafeId: auth.activeCafeId, isActive: true },
        select: { id: true, name: true },
      });
      if (!cat) {
        throw new AppError(404, 'NOT_FOUND', 'Expense category not found.');
      }

      const created = await tx.expense.create({
        data: {
          cafeId: auth.activeCafeId,
          categoryId: cat.id,
          expenseDate,
          amountPaise: input.amountPaise,
          paymentMethod: input.paymentMethod,
          fromCashDrawer,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          note,
          status: 'ACTIVE',
          createdByUserId: auth.userId,
        },
        include: { category: { select: { name: true } } },
      });

      await writeAuditLog(tx, {
        cafeId: auth.activeCafeId,
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'expense.created',
        entityType: 'expense',
        entityId: created.id,
        metadata: {
          expenseDate: input.expenseDate,
          amountPaise: created.amountPaise,
          categoryName: cat.name,
          paymentMethod: created.paymentMethod,
          fromCashDrawer: created.fromCashDrawer,
        },
      });
      return { statusCode: 201 as const, data: { ...serializeExpense(created), replayed: false } };
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const winner = await replayOrConflict();
      if (winner) return winner;
    }
    throw err;
  }
}

export async function cancelExpense(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  expenseId: string,
  reason: string,
) {
  assertOwnerOrManager(auth);
  const trimmedReason = reason.trim();
  if (trimmedReason.length < 2) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A reason is required to cancel an expense.');
  }

  return prisma.$transaction(async (tx) => {
    const found = await tx.expense.findFirst({
      where: { id: expenseId, cafeId: auth.activeCafeId },
      select: { id: true },
    });
    if (!found) {
      throw new AppError(404, 'NOT_FOUND', 'Expense not found.');
    }
    await tx.$queryRaw`SELECT id FROM expenses WHERE id = ${found.id}::uuid AND cafe_id = ${auth.activeCafeId}::uuid FOR UPDATE`;
    const existing = await tx.expense.findUniqueOrThrow({ where: { id: found.id } });
    if (existing.status === 'CANCELLED') {
      throw new AppError(409, 'ALREADY_CANCELLED', 'This expense is already cancelled.');
    }
    const updated = await tx.expense.update({
      where: { id: existing.id },
      data: {
        status: 'CANCELLED',
        cancelReason: trimmedReason,
        cancelledAt: new Date(),
        cancelledByUserId: auth.userId,
      },
      include: { category: { select: { name: true } } },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'expense.cancelled',
      entityType: 'expense',
      entityId: updated.id,
      reason: trimmedReason,
      metadata: {
        expenseDate: formatDateOnly(updated.expenseDate),
        amountPaise: updated.amountPaise,
        paymentMethod: updated.paymentMethod,
        fromCashDrawer: updated.fromCashDrawer,
      },
    });
    return serializeExpense(updated);
  });
}

// ---------------------------------------------------------------------------
// Vendors, Vendor Bills & Part Payments
// ---------------------------------------------------------------------------

export async function listVendors(prisma: PrismaClient, auth: StaffAuthContext) {
  assertOwnerOrManager(auth);
  const vendors = await prisma.vendor.findMany({
    where: { cafeId: auth.activeCafeId, isActive: true },
    include: {
      bills: {
        where: { status: 'ACTIVE' },
        include: { payments: { where: { status: 'ACTIVE' }, select: { amountPaise: true } } },
      },
    },
    orderBy: { name: 'asc' },
  });

  return vendors.map((v) => {
    let totalBilledPaise = 0;
    let totalPaidPaise = 0;
    for (const b of v.bills) {
      totalBilledPaise += b.amountPaise;
      totalPaidPaise += b.payments.reduce((s, p) => s + p.amountPaise, 0);
    }
    return {
      id: v.id,
      name: v.name,
      phone: v.phone,
      notes: v.notes,
      activeBillCount: v.bills.length,
      totalBilledPaise,
      totalPaidPaise,
      totalPendingPaise: Math.max(0, totalBilledPaise - totalPaidPaise),
    };
  });
}

export async function createVendor(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: { name: string; phone?: string | undefined; notes?: string | undefined },
) {
  assertOwnerOrManager(auth);
  const cleanName = input.name.trim();
  if (cleanName.length < 2 || cleanName.length > 100) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Vendor name must be 2–100 characters.');
  }
  const existing = await prisma.vendor.findFirst({
    where: { cafeId: auth.activeCafeId, name: { equals: cleanName, mode: 'insensitive' } },
    select: { id: true },
  });
  if (existing) {
    throw new AppError(409, 'DUPLICATE_VENDOR', 'A vendor with this name already exists.');
  }

  return prisma.$transaction(async (tx) => {
    const created = await tx.vendor.create({
      data: {
        cafeId: auth.activeCafeId,
        name: cleanName,
        phone: input.phone?.trim() || null,
        notes: input.notes?.trim() || null,
      },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'vendor.created',
      entityType: 'vendor',
      entityId: created.id,
      metadata: { name: created.name },
    });
    return {
      id: created.id,
      name: created.name,
      phone: created.phone,
      notes: created.notes,
      activeBillCount: 0,
      totalBilledPaise: 0,
      totalPaidPaise: 0,
      totalPendingPaise: 0,
    };
  });
}

function serializeVendorBill(b: {
  id: string;
  vendorId: string;
  vendor: { name: string };
  categoryId: string;
  category: { name: string };
  billDate: Date;
  billNumber: string | null;
  amountPaise: number;
  note: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  cancelReason: string | null;
  cancelledAt: Date | null;
  createdAt: Date;
  payments: Array<{
    id: string;
    paidDate: Date;
    amountPaise: number;
    paymentMethod: ExpensePaymentMethod;
    fromCashDrawer: boolean;
    reference: string | null;
    note: string | null;
    status: 'ACTIVE' | 'CANCELLED';
    cancelReason: string | null;
    cancelledAt: Date | null;
    createdAt: Date;
  }>;
}) {
  const paidPaise = b.payments
    .filter((p) => p.status === 'ACTIVE')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const pendingPaise = b.status === 'CANCELLED' ? 0 : Math.max(0, b.amountPaise - paidPaise);
  return {
    id: b.id,
    vendorId: b.vendorId,
    vendorName: b.vendor.name,
    categoryId: b.categoryId,
    categoryName: b.category.name,
    billDate: formatDateOnly(b.billDate),
    billNumber: b.billNumber,
    amountPaise: b.amountPaise,
    paidPaise,
    pendingPaise,
    note: b.note,
    status: b.status,
    cancelReason: b.cancelReason,
    cancelledAt: b.cancelledAt?.toISOString() ?? null,
    createdAt: b.createdAt.toISOString(),
    payments: b.payments.map((p) => ({
      id: p.id,
      paidDate: formatDateOnly(p.paidDate),
      amountPaise: p.amountPaise,
      paymentMethod: p.paymentMethod,
      fromCashDrawer: p.fromCashDrawer,
      reference: p.reference,
      note: p.note,
      status: p.status,
      cancelReason: p.cancelReason,
      cancelledAt: p.cancelledAt?.toISOString() ?? null,
      createdAt: p.createdAt.toISOString(),
    })),
  };
}

export async function listVendorBills(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  opts: { vendorId?: string; from?: string; to?: string; includeCancelled?: boolean },
) {
  assertOwnerOrManager(auth);
  const dateFilter: Prisma.DateTimeFilter = {};
  if (opts.from) dateFilter.gte = parseDateOnly(opts.from, 'from');
  if (opts.to) dateFilter.lte = parseDateOnly(opts.to, 'to');

  const rows = await prisma.vendorBill.findMany({
    where: {
      cafeId: auth.activeCafeId,
      ...(opts.vendorId ? { vendorId: opts.vendorId } : {}),
      ...(opts.from || opts.to ? { billDate: dateFilter } : {}),
      ...(opts.includeCancelled ? {} : { status: 'ACTIVE' }),
    },
    include: {
      vendor: { select: { name: true } },
      category: { select: { name: true } },
      payments: { orderBy: [{ paidDate: 'desc' }, { createdAt: 'desc' }] },
    },
    orderBy: [{ billDate: 'desc' }, { createdAt: 'desc' }],
    take: 500,
  });
  return rows.map(serializeVendorBill);
}

export async function createVendorBill(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: {
    idempotencyKey: string;
    vendorId: string;
    categoryId: string;
    billDate: string;
    billNumber?: string | undefined;
    amountPaise: number;
    note?: string | undefined;
  },
) {
  assertOwnerOrManager(auth);
  const billDate = parseDateOnly(input.billDate, 'billDate');
  const billNumber = input.billNumber?.trim() || null;
  const note = input.note?.trim() || null;
  const requestHash = hashPayload({
    kind: 'vendor_bill',
    vendorId: input.vendorId,
    categoryId: input.categoryId,
    billDate: input.billDate,
    billNumber,
    amountPaise: input.amountPaise,
    note,
  });

  const replayOrConflict = async () => {
    const existing = await prisma.vendorBill.findFirst({
      where: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
      include: {
        vendor: { select: { name: true } },
        category: { select: { name: true } },
        payments: { orderBy: [{ paidDate: 'desc' }, { createdAt: 'desc' }] },
      },
    });
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This Idempotency-Key was already used for a different vendor bill.',
      );
    }
    return { statusCode: 200 as const, data: { ...serializeVendorBill(existing), replayed: true } };
  };

  const pre = await replayOrConflict();
  if (pre) return pre;

  try {
    return await prisma.$transaction(async (tx) => {
      const [vendor, cat] = await Promise.all([
        tx.vendor.findFirst({ where: { id: input.vendorId, cafeId: auth.activeCafeId, isActive: true }, select: { id: true, name: true } }),
        tx.expenseCategory.findFirst({ where: { id: input.categoryId, cafeId: auth.activeCafeId, isActive: true }, select: { id: true, name: true } }),
      ]);
      if (!vendor) throw new AppError(404, 'NOT_FOUND', 'Vendor not found.');
      if (!cat) throw new AppError(404, 'NOT_FOUND', 'Expense category not found.');

      const created = await tx.vendorBill.create({
        data: {
          cafeId: auth.activeCafeId,
          vendorId: vendor.id,
          categoryId: cat.id,
          billDate,
          billNumber,
          amountPaise: input.amountPaise,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          note,
          status: 'ACTIVE',
          createdByUserId: auth.userId,
        },
        include: {
          vendor: { select: { name: true } },
          category: { select: { name: true } },
          payments: true,
        },
      });

      await writeAuditLog(tx, {
        cafeId: auth.activeCafeId,
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'vendor_bill.created',
        entityType: 'vendor_bill',
        entityId: created.id,
        metadata: {
          vendorName: vendor.name,
          categoryName: cat.name,
          billDate: input.billDate,
          amountPaise: created.amountPaise,
        },
      });
      return { statusCode: 201 as const, data: { ...serializeVendorBill(created), replayed: false } };
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const winner = await replayOrConflict();
      if (winner) return winner;
    }
    throw err;
  }
}

export async function cancelVendorBill(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  billId: string,
  reason: string,
) {
  assertOwnerOrManager(auth);
  const trimmedReason = reason.trim();
  if (trimmedReason.length < 2) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A reason is required to cancel a vendor bill.');
  }

  return prisma.$transaction(async (tx) => {
    const found = await tx.vendorBill.findFirst({
      where: { id: billId, cafeId: auth.activeCafeId },
      select: { id: true },
    });
    if (!found) throw new AppError(404, 'NOT_FOUND', 'Vendor bill not found.');
    await tx.$queryRaw`SELECT id FROM vendor_bills WHERE id = ${found.id}::uuid AND cafe_id = ${auth.activeCafeId}::uuid FOR UPDATE`;

    const existing = await tx.vendorBill.findUniqueOrThrow({
      where: { id: found.id },
      include: { payments: { where: { status: 'ACTIVE' }, select: { id: true } } },
    });
    if (existing.status === 'CANCELLED') {
      throw new AppError(409, 'ALREADY_CANCELLED', 'This vendor bill is already cancelled.');
    }
    if (existing.payments.length > 0) {
      throw new AppError(
        409,
        'CANCEL_PAYMENTS_FIRST',
        'Cancel active payments on this bill before cancelling the bill.',
      );
    }

    const updated = await tx.vendorBill.update({
      where: { id: existing.id },
      data: {
        status: 'CANCELLED',
        cancelReason: trimmedReason,
        cancelledAt: new Date(),
        cancelledByUserId: auth.userId,
      },
      include: {
        vendor: { select: { name: true } },
        category: { select: { name: true } },
        payments: { orderBy: [{ paidDate: 'desc' }, { createdAt: 'desc' }] },
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'vendor_bill.cancelled',
      entityType: 'vendor_bill',
      entityId: updated.id,
      reason: trimmedReason,
      metadata: {
        billDate: formatDateOnly(updated.billDate),
        amountPaise: updated.amountPaise,
      },
    });
    return serializeVendorBill(updated);
  });
}

export async function recordVendorBillPayment(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  billId: string,
  input: {
    idempotencyKey: string;
    paidDate: string;
    amountPaise: number;
    paymentMethod: ExpensePaymentMethod;
    fromCashDrawer?: boolean | undefined;
    reference?: string | undefined;
    note?: string | undefined;
  },
) {
  assertOwnerOrManager(auth);
  const fromCashDrawer = Boolean(input.fromCashDrawer);
  assertDrawerRule(input.paymentMethod, fromCashDrawer);
  const paidDate = parseDateOnly(input.paidDate, 'paidDate');
  const reference = input.reference?.trim() || null;
  const note = input.note?.trim() || null;
  const requestHash = hashPayload({
    kind: 'vendor_bill_payment',
    vendorBillId: billId,
    paidDate: input.paidDate,
    amountPaise: input.amountPaise,
    paymentMethod: input.paymentMethod,
    fromCashDrawer,
    reference,
    note,
  });

  const replayOrConflict = async () => {
    const existing = await prisma.vendorBillPayment.findFirst({
      where: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
    });
    if (!existing) return null;
    if (existing.vendorBillId !== billId || existing.requestHash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This Idempotency-Key was already used for a different vendor payment.',
      );
    }
    const refreshed = await prisma.vendorBill.findUniqueOrThrow({
      where: { id: existing.vendorBillId },
      include: {
        vendor: { select: { name: true } },
        category: { select: { name: true } },
        payments: { orderBy: [{ paidDate: 'desc' }, { createdAt: 'desc' }] },
      },
    });
    return {
      statusCode: 200 as const,
      data: {
        payment: {
          id: existing.id,
          vendorBillId: existing.vendorBillId,
          paidDate: formatDateOnly(existing.paidDate),
          amountPaise: existing.amountPaise,
          paymentMethod: existing.paymentMethod,
          fromCashDrawer: existing.fromCashDrawer,
          status: existing.status,
        },
        bill: serializeVendorBill(refreshed),
        replayed: true,
      },
    };
  };

  const pre = await replayOrConflict();
  if (pre) return pre;

  try {
    return await prisma.$transaction(async (tx) => {
      const found = await tx.vendorBill.findFirst({
        where: { id: billId, cafeId: auth.activeCafeId },
        select: { id: true },
      });
      if (!found) throw new AppError(404, 'NOT_FOUND', 'Vendor bill not found.');
      await tx.$queryRaw`SELECT id FROM vendor_bills WHERE id = ${found.id}::uuid AND cafe_id = ${auth.activeCafeId}::uuid FOR UPDATE`;

      // Re-check inside lock to avoid races with a concurrent winner
      const existingInTx = await tx.vendorBillPayment.findFirst({
        where: { cafeId: auth.activeCafeId, idempotencyKey: input.idempotencyKey },
      });
      if (existingInTx) {
        if (existingInTx.vendorBillId !== billId || existingInTx.requestHash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'This Idempotency-Key was already used for a different vendor payment.',
          );
        }
        const refreshed = await tx.vendorBill.findUniqueOrThrow({
          where: { id: billId },
          include: {
            vendor: { select: { name: true } },
            category: { select: { name: true } },
            payments: { orderBy: [{ paidDate: 'desc' }, { createdAt: 'desc' }] },
          },
        });
        return {
          statusCode: 200 as const,
          data: {
            payment: {
              id: existingInTx.id,
              vendorBillId: existingInTx.vendorBillId,
              paidDate: formatDateOnly(existingInTx.paidDate),
              amountPaise: existingInTx.amountPaise,
              paymentMethod: existingInTx.paymentMethod,
              fromCashDrawer: existingInTx.fromCashDrawer,
              status: existingInTx.status,
            },
            bill: serializeVendorBill(refreshed),
            replayed: true,
          },
        };
      }

      const bill = await tx.vendorBill.findUniqueOrThrow({
        where: { id: found.id },
        include: { payments: { where: { status: 'ACTIVE' }, select: { amountPaise: true } } },
      });
      if (bill.status === 'CANCELLED') {
        throw new AppError(409, 'BILL_CANCELLED', 'Cannot pay a cancelled vendor bill.');
      }
      const alreadyPaid = bill.payments.reduce((sum, p) => sum + p.amountPaise, 0);
      if (alreadyPaid + input.amountPaise > bill.amountPaise) {
        throw new AppError(
          409,
          'OVERPAYMENT_NOT_ALLOWED',
          'Payment amount exceeds the pending balance on this vendor bill.',
          { amountPaise: bill.amountPaise, paidPaise: alreadyPaid, pendingPaise: bill.amountPaise - alreadyPaid },
        );
      }

      const payment = await tx.vendorBillPayment.create({
        data: {
          cafeId: auth.activeCafeId,
          vendorBillId: bill.id,
          paidDate,
          amountPaise: input.amountPaise,
          paymentMethod: input.paymentMethod,
          fromCashDrawer,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          reference,
          note,
          status: 'ACTIVE',
          createdByUserId: auth.userId,
        },
      });

      await writeAuditLog(tx, {
        cafeId: auth.activeCafeId,
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'vendor_bill_payment.created',
        entityType: 'vendor_bill_payment',
        entityId: payment.id,
        metadata: {
          vendorBillId: bill.id,
          paidDate: input.paidDate,
          amountPaise: payment.amountPaise,
          paymentMethod: payment.paymentMethod,
          fromCashDrawer: payment.fromCashDrawer,
        },
      });

      const refreshed = await tx.vendorBill.findUniqueOrThrow({
        where: { id: bill.id },
        include: {
          vendor: { select: { name: true } },
          category: { select: { name: true } },
          payments: { orderBy: [{ paidDate: 'desc' }, { createdAt: 'desc' }] },
        },
      });
      return {
        statusCode: 201 as const,
        data: {
          payment: {
            id: payment.id,
            vendorBillId: payment.vendorBillId,
            paidDate: formatDateOnly(payment.paidDate),
            amountPaise: payment.amountPaise,
            paymentMethod: payment.paymentMethod,
            fromCashDrawer: payment.fromCashDrawer,
            status: payment.status,
          },
          bill: serializeVendorBill(refreshed),
          replayed: false,
        },
      };
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const winner = await replayOrConflict();
      if (winner) return winner;
    }
    throw err;
  }
}

export async function cancelVendorBillPayment(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  paymentId: string,
  reason: string,
) {
  assertOwnerOrManager(auth);
  const trimmedReason = reason.trim();
  if (trimmedReason.length < 2) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A reason is required to cancel a vendor payment.');
  }

  return prisma.$transaction(async (tx) => {
    const found = await tx.vendorBillPayment.findFirst({
      where: { id: paymentId, cafeId: auth.activeCafeId },
      select: { id: true, vendorBillId: true },
    });
    if (!found) throw new AppError(404, 'NOT_FOUND', 'Vendor payment not found.');
    await tx.$queryRaw`SELECT id FROM vendor_bill_payments WHERE id = ${found.id}::uuid AND cafe_id = ${auth.activeCafeId}::uuid FOR UPDATE`;

    const existing = await tx.vendorBillPayment.findUniqueOrThrow({ where: { id: found.id } });
    if (existing.status === 'CANCELLED') {
      throw new AppError(409, 'ALREADY_CANCELLED', 'This payment is already cancelled.');
    }

    const updated = await tx.vendorBillPayment.update({
      where: { id: existing.id },
      data: {
        status: 'CANCELLED',
        cancelReason: trimmedReason,
        cancelledAt: new Date(),
        cancelledByUserId: auth.userId,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'vendor_bill_payment.cancelled',
      entityType: 'vendor_bill_payment',
      entityId: updated.id,
      reason: trimmedReason,
      metadata: {
        vendorBillId: updated.vendorBillId,
        paidDate: formatDateOnly(updated.paidDate),
        amountPaise: updated.amountPaise,
        paymentMethod: updated.paymentMethod,
        fromCashDrawer: updated.fromCashDrawer,
      },
    });

    const refreshed = await tx.vendorBill.findUniqueOrThrow({
      where: { id: found.vendorBillId },
      include: {
        vendor: { select: { name: true } },
        category: { select: { name: true } },
        payments: { orderBy: [{ paidDate: 'desc' }, { createdAt: 'desc' }] },
      },
    });
    return serializeVendorBill(refreshed);
  });
}
