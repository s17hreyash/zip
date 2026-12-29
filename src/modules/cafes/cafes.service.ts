import type {
  DeviceType,
  PrismaClient,
  PrinterRole,
  PrinterTransport,
  TaxPricingMode,
} from '@prisma/client';
import { generateOpaqueToken, hashToken } from '../../shared/crypto.js';
import { AppError, type StaffAuthContext } from '../../shared/types.js';
import { writeAuditLog } from '../audit/audit.service.js';

export async function getCafeOverview(prisma: PrismaClient, cafeId: string) {
  const [cafe, settings, hours] = await Promise.all([
    prisma.cafe.findUnique({ where: { id: cafeId } }),
    prisma.cafeSettings.findUnique({ where: { cafeId } }),
    prisma.cafeOperatingHours.findMany({
      where: { cafeId },
      orderBy: { dayOfWeek: 'asc' },
    }),
  ]);
  if (!cafe) {
    throw new AppError(404, 'NOT_FOUND', 'Cafe not found.');
  }
  return { cafe, settings, hours };
}

export interface UpdateCafeSettingsInput {
  payAtPickupEnabled?: boolean;
  directDeliveryEnabled?: boolean;
  deliveryFeePaise?: number;
  taxEnabled?: boolean;
  taxPricingMode?: TaxPricingMode;
  defaultGstBps?: number;
  offlineHeartbeatTimeoutSec?: number;
  deviceAckTimeoutSec?: number;
  deliveryAcceptTimeoutSec?: number;
  prearrivalPrepBufferMin?: number;
  noshowGraceMin?: number;
  tableSessionSettledCloseMin?: number;
  tableSessionIdleCloseMin?: number;
  suspiciousUnpaidOrderLimit?: number;
  suspiciousOrderValuePaise?: number;
  regularVisitThreshold30d?: number;
  visitGroupingWindowMin?: number;
  receiptQrValidHours?: number;
  offlinePinWindowHours?: number;
  offlineIdleLockMin?: number;
  counterPhoneWarnPerDay?: number;
  maxStaffDiscountBps?: number;
  maxManagerDiscountBps?: number;
  maxManagerDiscountPaise?: number;
}

export async function updateCafeSettings(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: UpdateCafeSettingsInput,
) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.cafeSettings.upsert({
      where: { cafeId: auth.activeCafeId },
      update: {},
      create: { cafeId: auth.activeCafeId },
    });

    const updated = await tx.cafeSettings.update({
      where: { cafeId: auth.activeCafeId },
      data: input,
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'cafe.settings_updated',
      entityType: 'cafe_settings',
      entityId: auth.activeCafeId,
      metadata: { before: existing, after: updated },
    });

    return updated;
  });
}

export async function updateCafeUpi(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: { upiId: string | null; upiPayeeName: string | null },
) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.cafeSettings.upsert({
      where: { cafeId: auth.activeCafeId },
      update: {},
      create: { cafeId: auth.activeCafeId },
    });

    const updated = await tx.cafeSettings.update({
      where: { cafeId: auth.activeCafeId },
      data: {
        upiId: input.upiId,
        upiPayeeName: input.upiPayeeName,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'cafe.upi_settings_updated',
      entityType: 'cafe_settings',
      entityId: auth.activeCafeId,
      metadata: {
        before: { upiId: existing.upiId, upiPayeeName: existing.upiPayeeName },
        after: { upiId: updated.upiId, upiPayeeName: updated.upiPayeeName },
      },
    });

    return {
      upiId: updated.upiId,
      upiPayeeName: updated.upiPayeeName,
    };
  });
}

export interface OperatingHourInput {
  dayOfWeek: number;
  isClosed: boolean;
  openTimeLocal: string | null; // "HH:MM"
  closeTimeLocal: string | null;
}

function toTimeDate(hhmm: string | null): Date | null {
  if (!hhmm) return null;
  return new Date(`1970-01-01T${hhmm}:00.000Z`);
}

export async function replaceOperatingHours(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  hours: OperatingHourInput[],
) {
  return prisma.$transaction(async (tx) => {
    await tx.cafeOperatingHours.deleteMany({ where: { cafeId: auth.activeCafeId } });
    for (const h of hours) {
      await tx.cafeOperatingHours.create({
        data: {
          cafeId: auth.activeCafeId,
          dayOfWeek: h.dayOfWeek,
          isClosed: h.isClosed,
          openTimeLocal: h.isClosed ? null : toTimeDate(h.openTimeLocal),
          closeTimeLocal: h.isClosed ? null : toTimeDate(h.closeTimeLocal),
        },
      });
    }
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'cafe.hours_updated',
      entityType: 'cafe_operating_hours',
      entityId: auth.activeCafeId,
      metadata: { dayCount: hours.length },
    });

    return tx.cafeOperatingHours.findMany({
      where: { cafeId: auth.activeCafeId },
      orderBy: { dayOfWeek: 'asc' },
    });
  });
}

export async function setCafeOnlineOverride(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  manualOfflineOverride: boolean,
) {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.cafe.update({
      where: { id: auth.activeCafeId },
      data: {
        manualOfflineOverride,
        ...(manualOfflineOverride ? { onlineStatus: 'OFFLINE' } : {}),
      },
      select: { id: true, onlineStatus: true, manualOfflineOverride: true },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'cafe.online_override_updated',
      entityType: 'cafe',
      entityId: auth.activeCafeId,
      metadata: { manualOfflineOverride },
    });
    return updated;
  });
}

export async function listTables(prisma: PrismaClient, cafeId: string) {
  return prisma.cafeTable.findMany({
    where: { cafeId },
    select: { id: true, cafeId: true, tableLabel: true, area: true, isActive: true },
    orderBy: [{ area: 'asc' }, { tableLabel: 'asc' }],
  });
}

export async function createTable(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  tableLabel: string,
  area = 'Main',
) {
  const existing = await prisma.cafeTable.findUnique({
    where: { cafeId_tableLabel: { cafeId: auth.activeCafeId, tableLabel } },
  });
  if (existing) {
    throw new AppError(409, 'DUPLICATE_TABLE_LABEL', 'A table with that label already exists.');
  }

  const rawQrToken = generateOpaqueToken();
  const qrTokenHash = hashToken(rawQrToken);

  return prisma.$transaction(async (tx) => {
    const table = await tx.cafeTable.create({
      data: { cafeId: auth.activeCafeId, tableLabel, area, qrTokenHash },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'table.created',
      entityType: 'cafe_table',
      entityId: table.id,
      metadata: { tableLabel, area },
    });
    return {
      id: table.id,
      tableLabel: table.tableLabel,
      area: table.area,
      isActive: table.isActive,
      qrToken: rawQrToken,
    };
  });
}

export async function updateTable(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  tableId: string,
  input: { tableLabel?: string; area?: string; isActive?: boolean },
) {
  const existing = await prisma.cafeTable.findFirst({
    where: { id: tableId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Table not found.');
  }
  if (input.tableLabel !== undefined && input.tableLabel !== existing.tableLabel) {
    const dup = await prisma.cafeTable.findUnique({
      where: { cafeId_tableLabel: { cafeId: auth.activeCafeId, tableLabel: input.tableLabel } },
    });
    if (dup) {
      throw new AppError(409, 'DUPLICATE_TABLE_LABEL', 'A table with that label already exists.');
    }
  }
  return prisma.$transaction(async (tx) => {
    const updated = await tx.cafeTable.update({
      where: { id: existing.id },
      data: input,
      select: { id: true, cafeId: true, tableLabel: true, area: true, isActive: true },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'table.updated',
      entityType: 'cafe_table',
      entityId: existing.id,
      metadata: {
        before: { tableLabel: existing.tableLabel, area: existing.area, isActive: existing.isActive },
        after: { tableLabel: updated.tableLabel, area: updated.area, isActive: updated.isActive },
      },
    });
    return updated;
  });
}

export async function regenerateTableQr(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  tableId: string,
) {
  const existing = await prisma.cafeTable.findFirst({
    where: { id: tableId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Table not found.');
  }

  const rawQrToken = generateOpaqueToken();
  const qrTokenHash = hashToken(rawQrToken);

  return prisma.$transaction(async (tx) => {
    await tx.cafeTable.update({
      where: { id: existing.id },
      data: { qrTokenHash },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'table.qr_regenerated',
      entityType: 'cafe_table',
      entityId: existing.id,
    });
    return {
      id: existing.id,
      tableLabel: existing.tableLabel,
      qrToken: rawQrToken,
    };
  });
}

export async function listDevices(prisma: PrismaClient, cafeId: string) {
  return prisma.device.findMany({
    where: { cafeId, isVirtualOnline: false },
    orderBy: { createdAt: 'asc' },
  });
}

export async function createDevice(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: {
    deviceCode: string;
    label: string;
    deviceType: DeviceType;
    osPlatform: string;
  },
) {
  const existing = await prisma.device.findUnique({
    where: { cafeId_deviceCode: { cafeId: auth.activeCafeId, deviceCode: input.deviceCode } },
  });
  if (existing) {
    throw new AppError(409, 'DUPLICATE_DEVICE_CODE', 'A device with that code already exists in this cafe.');
  }

  return prisma.$transaction(async (tx) => {
    const device = await tx.device.create({
      data: {
        cafeId: auth.activeCafeId,
        deviceCode: input.deviceCode,
        label: input.label,
        deviceType: input.deviceType,
        osPlatform: input.osPlatform,
      },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'device.registered',
      entityType: 'device',
      entityId: device.id,
      metadata: { deviceCode: device.deviceCode, deviceType: device.deviceType },
    });
    return device;
  });
}

export async function revokeDevice(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  deviceId: string,
) {
  const existing = await prisma.device.findFirst({
    where: { id: deviceId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Device not found.');
  }
  if (existing.isVirtualOnline) {
    throw new AppError(409, 'CANNOT_REVOKE_VIRTUAL_DEVICE', 'The virtual online device cannot be revoked.');
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.device.update({
      where: { id: existing.id },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    await tx.staffSession.updateMany({
      where: { activeCafeId: auth.activeCafeId, deviceId: existing.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'device.revoked',
      entityType: 'device',
      entityId: existing.id,
      metadata: { deviceCode: existing.deviceCode },
    });
    return updated;
  });
}

export async function listPrinters(prisma: PrismaClient, cafeId: string) {
  return prisma.printer.findMany({
    where: { cafeId },
    orderBy: { createdAt: 'asc' },
  });
}

export async function createPrinter(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  input: {
    deviceId: string;
    name: string;
    printerRole: PrinterRole;
    transport: PrinterTransport;
    connectionTarget?: string | null;
    paperWidthMm?: number;
    modelName?: string | null;
  },
) {
  const device = await prisma.device.findFirst({
    where: { id: input.deviceId, cafeId: auth.activeCafeId },
  });
  if (!device) {
    throw new AppError(404, 'NOT_FOUND', 'Device not found.');
  }

  return prisma.$transaction(async (tx) => {
    const printer = await tx.printer.create({
      data: {
        cafeId: auth.activeCafeId,
        deviceId: input.deviceId,
        name: input.name,
        printerRole: input.printerRole,
        transport: input.transport,
        connectionTarget: input.connectionTarget ?? null,
        paperWidthMm: input.paperWidthMm ?? 80,
        modelName: input.modelName ?? null,
        supportStatus: 'UNTESTED_FALLBACK', // Never CERTIFIED until physically tested!
      },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'printer.created',
      entityType: 'printer',
      entityId: printer.id,
      metadata: { transport: printer.transport, supportStatus: printer.supportStatus },
    });
    return printer;
  });
}

export async function updatePrinter(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  printerId: string,
  input: {
    name?: string;
    printerRole?: PrinterRole;
    transport?: PrinterTransport;
    connectionTarget?: string | null;
    paperWidthMm?: number;
    modelName?: string | null;
    isActive?: boolean;
  },
) {
  const existing = await prisma.printer.findFirst({
    where: { id: printerId, cafeId: auth.activeCafeId },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Printer not found.');
  }
  return prisma.$transaction(async (tx) => {
    const updated = await tx.printer.update({
      where: { id: existing.id },
      data: input,
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'printer.updated',
      entityType: 'printer',
      entityId: existing.id,
    });
    return updated;
  });
}
