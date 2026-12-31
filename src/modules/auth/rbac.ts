import type { StaffRole } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError, type StaffAuthContext } from '../../shared/types.js';

export type Permission =
  | 'staff.members.read'
  | 'staff.members.manage'
  | 'staff.password_reset.issue'
  | 'audit_logs.read'
  | 'cafe.settings.manage'
  | 'cafe.upi.update'
  | 'cafe.hours.manage'
  | 'cafe.online_override'
  | 'cafe.tables.manage'
  | 'cafe.devices.manage'
  | 'cafe.printers.manage'
  | 'menu.manage'
  | 'menu.availability.toggle'
  | 'menu.publish'
  | 'customers.phone.read'
  | 'order.cancel_ready'
  | 'order.item_void'
  | 'payment.waive'
  | 'payment.refund'
  | 'day_end.close'
  | 'reports.read'
  | 'expenses.manage';

// Permissions that can NEVER be escalated to non-OWNER roles via permissions_json overrides.
const OWNER_ONLY_HARD_LOCK: ReadonlySet<Permission> = new Set<Permission>([
  'staff.members.manage',
  'staff.password_reset.issue',
  'audit_logs.read',
  'cafe.upi.update',
  'cafe.settings.manage',
]);

const ROLE_PERMISSIONS: Record<StaffRole, ReadonlySet<Permission>> = {
  OWNER: new Set<Permission>([
    'staff.members.read',
    'staff.members.manage',
    'staff.password_reset.issue',
    'audit_logs.read',
    'cafe.settings.manage',
    'cafe.upi.update',
    'cafe.hours.manage',
    'cafe.online_override',
    'cafe.tables.manage',
    'cafe.devices.manage',
    'cafe.printers.manage',
    'menu.manage',
    'menu.availability.toggle',
    'menu.publish',
    'customers.phone.read',
    'order.cancel_ready',
    'order.item_void',
    'payment.waive',
    'payment.refund',
    'day_end.close',
    'reports.read',
    'expenses.manage',
  ]),
  MANAGER: new Set<Permission>([
    'staff.members.read',
    'cafe.hours.manage',
    'cafe.online_override',
    'cafe.tables.manage',
    'cafe.devices.manage',
    'cafe.printers.manage',
    'menu.manage',
    'menu.availability.toggle',
    'menu.publish',
    'customers.phone.read',
    'order.cancel_ready',
    'order.item_void',
    'payment.waive',
    'payment.refund',
    'day_end.close',
    'reports.read',
    'expenses.manage',
  ]),
  BARISTA_STAFF: new Set<Permission>([]),
};

export function hasPermission(role: StaffRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/**
 * Checks role defaults PLUS per-staff boolean overrides in permissionsJson.
 * Non-OWNER accounts can never escalate OWNER-only hard-locked permissions.
 */
export function hasEffectivePermission(auth: StaffAuthContext, permission: Permission): boolean {
  const override = auth.permissionsJson[permission];
  if (auth.role !== 'OWNER' && OWNER_ONLY_HARD_LOCK.has(permission)) {
    return false;
  }
  if (typeof override === 'boolean') {
    // Even an OWNER shouldn't accidentally lock themselves out of core OWNER-only ops
    if (auth.role === 'OWNER' && OWNER_ONLY_HARD_LOCK.has(permission)) {
      return true;
    }
    return override;
  }
  return ROLE_PERMISSIONS[auth.role].has(permission);
}

export function requirePermission(permission: Permission) {
  return async function checkPermission(req: FastifyRequest, _reply: FastifyReply) {
    if (!req.staffAuth) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    }
    if (!hasEffectivePermission(req.staffAuth, permission)) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
  };
}
