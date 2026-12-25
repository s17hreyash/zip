import type { StaffRole } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../../shared/types.js';

export type Permission =
  | 'staff.members.read'
  | 'staff.members.manage'
  | 'staff.password_reset.issue'
  | 'audit_logs.read'
  | 'cafe.upi.update'
  | 'order.cancel_ready'
  | 'payment.waive'
  | 'day_end.close';

const ROLE_PERMISSIONS: Record<StaffRole, ReadonlySet<Permission>> = {
  OWNER: new Set<Permission>([
    'staff.members.read',
    'staff.members.manage',
    'staff.password_reset.issue',
    'audit_logs.read',
    'cafe.upi.update',
    'order.cancel_ready',
    'payment.waive',
    'day_end.close',
  ]),
  MANAGER: new Set<Permission>([
    'staff.members.read',
    'order.cancel_ready',
    'payment.waive',
    'day_end.close',
  ]),
  BARISTA_STAFF: new Set<Permission>([]),
};

export function hasPermission(role: StaffRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function requirePermission(permission: Permission) {
  return async function checkPermission(req: FastifyRequest, _reply: FastifyReply) {
    if (!req.staffAuth) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    }
    if (!hasPermission(req.staffAuth.role, permission)) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
  };
}
