import {
  DEFAULT_ROLES,
  OWNER_GRANTS,
  can,
  canDiscount,
  grantsOf,
  normalizePermissions,
  type Grants,
  type Permission,
} from '../../domain/permissions';
import type { AuditEvent, RoleRecord, Staff } from '../db/schema';
import { queueOutbox } from './outbox';
import { actionTables } from '../sync/actions';
import type { Deps } from './deps';
import { ValidationError } from './errors';

export type RoleMap = ReadonlyMap<string, RoleRecord>;

export async function loadRoles(deps: Deps): Promise<RoleMap> {
  return new Map((await deps.db.roles.toArray()).map((r) => [r.id, r]));
}

/**
 * What a staff member may do on this tablet. An owner can do everything. Otherwise their role's permissions; a staff member whose
 * role this tablet does not know (not pulled yet, or none assigned) gets the Cashier defaults, which is what the server assigns.
 */
export function grantsForStaff(staff: Pick<Staff, 'role' | 'roleId'>, roles: RoleMap): Grants {
  if (staff.role === 'owner') return OWNER_GRANTS;
  const role = staff.roleId ? roles.get(staff.roleId) : undefined;
  if (role) return grantsOf({ permissions: normalizePermissions(role.permissions), maxDiscountPct: role.maxDiscountPct });
  return grantsOf(DEFAULT_ROLES.cashier);
}

/** Does this staff member hold the permission (and, for a discount, a cap that reaches `discountPct`)? */
export function staffCan(staff: Pick<Staff, 'role' | 'roleId'>, roles: RoleMap, p: Permission, discountPct?: number): boolean {
  const g = grantsForStaff(staff, roles);
  return discountPct === undefined ? can(g, p) : canDiscount(g, discountPct);
}

/**
 * Records a tablet-only event (drawer opened without a sale, a line voided before payment, a receipt reprinted) in the audit log.
 * It goes through the outbox like any action, so it reaches the server when the tablet is online. `approvedBy` is the manager
 * whose permission allowed it when the staff member's own role did not.
 */
export async function recordAuditEvent(
  deps: Deps,
  e: { kind: AuditEvent['kind']; staffId: string; approvedBy?: string | null; detail?: Record<string, unknown> },
): Promise<void> {
  if (e.staffId.trim() === '') throw new ValidationError('A staff member is required');
  const { db } = deps;
  const event: AuditEvent = {
    id: deps.newId(),
    kind: e.kind,
    staffId: e.staffId,
    approvedBy: e.approvedBy ?? null,
    at: deps.now().toISOString(),
    detail: e.detail ?? {},
  };
  await db.transaction('rw', actionTables(db), () => queueOutbox(deps, 'audit', event.id, { event }));
}
