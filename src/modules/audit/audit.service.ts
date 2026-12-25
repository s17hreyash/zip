import type { Prisma, PrismaClient } from '@prisma/client';
import { sanitizeForLog } from '../../shared/logger.js';

export type DbClient = PrismaClient | Prisma.TransactionClient;

export interface AuditLogInput {
  cafeId: string;
  actorUserId?: string | null;
  actorRole?: string | null;
  deviceId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Append-only audit log writer. Never exposes UPDATE or DELETE.
 * Metadata is sanitized before persistence so raw phones, OTPs, PINs,
 * passwords, and tokens never enter audit_logs.
 */
export async function writeAuditLog(db: DbClient, input: AuditLogInput): Promise<void> {
  const safeMeta = input.metadata
    ? (sanitizeForLog(input.metadata) as Prisma.InputJsonValue)
    : {};

  await db.auditLog.create({
    data: {
      cafeId: input.cafeId,
      actorUserId: input.actorUserId ?? null,
      actorRole: input.actorRole ?? null,
      deviceId: input.deviceId ?? null,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId ?? null,
      reason: input.reason ?? null,
      metadataJson: safeMeta,
    },
  });
}

export async function listAuditLogs(
  db: DbClient,
  cafeId: string,
  limit = 50,
  cursorId?: bigint,
) {
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  const rows = await db.auditLog.findMany({
    where: {
      cafeId,
      ...(cursorId !== undefined ? { id: { lt: cursorId } } : {}),
    },
    orderBy: { id: 'desc' },
    take: safeLimit,
  });

  return rows.map((row) => ({
    id: row.id.toString(),
    cafeId: row.cafeId,
    actorUserId: row.actorUserId,
    actorRole: row.actorRole,
    deviceId: row.deviceId,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    reason: row.reason,
    metadata: row.metadataJson,
    createdAt: row.createdAt.toISOString(),
  }));
}
