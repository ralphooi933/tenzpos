import { ValidationError } from '../../counter/services/errors';
import { normalizePermissions, type Permission } from '../../domain/permissions';
import { toCamel, toSnake } from '../../counter/sync/mapping';
import { GatewayError, selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { assertUnchanged, snapshot } from './unchanged';

export interface RoleRow {
  id: string;
  name: string;
  permissions: Permission[];
  maxDiscountPct: number;
  preset: 'cashier' | 'supervisor' | 'manager' | null;
}

/** What the signed-in back-office user may do. `unrestricted` means an owner, or a manager with no role override. */
export interface MyPermissions {
  role: 'owner' | 'manager' | 'none';
  unrestricted: boolean;
  permissions: Permission[];
}

const REASONS: Record<string, string> = {
  'the default roles cannot be deleted': 'The three default roles cannot be deleted. You can edit what they allow.',
  'role in use': 'Some staff or managers still have this role. Give them another role first.',
  'cannot grant a permission you do not have': 'You can only give permissions you hold yourself.',
  'cannot grant a bigger discount than your own': 'You cannot allow a bigger discount than your own.',
  'only a manager can have a role override': 'Only a manager can have a role override.',
  'not owner': 'Only an owner or manager can do this.',
  'unknown role': 'That role no longer exists.',
  'unknown staff': 'That staff member no longer exists.',
  'an owner has every permission': 'An owner already has every permission.',
};

const PRESET_ORDER = { cashier: 0, supervisor: 1, manager: 2 } as const;

const asRole = (r: Row): RoleRow => {
  const c = toCamel(r);
  const preset = c.preset === 'cashier' || c.preset === 'supervisor' || c.preset === 'manager' ? c.preset : null;
  return {
    id: c.id as string,
    name: c.name as string,
    permissions: normalizePermissions(c.permissions),
    maxDiscountPct: Number(c.maxDiscountPct ?? 0),
    preset,
  };
};

async function mapRejected<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    if (e instanceof GatewayError && e.kind === 'constraint') throw new ValidationError('A role with that name already exists.');
    throw e;
  }
}

/** The shop's roles: the three defaults first, then custom roles by name. */
export async function listRoles(deps: BoDeps): Promise<RoleRow[]> {
  const rows = (await selectAll(deps.gw, 'shop_roles', { order: [{ col: 'name' }, { col: 'id' }] })).map(asRole);
  const rank = (r: RoleRow) => (r.preset ? PRESET_ORDER[r.preset] : 9);
  return rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

function check(a: { name: string; maxDiscountPct: number }): string {
  const name = a.name.trim();
  if (name === '') throw new ValidationError('Enter a role name');
  if (name.length > 40) throw new ValidationError('The role name is at most 40 characters');
  if (!Number.isInteger(a.maxDiscountPct) || a.maxDiscountPct < 0 || a.maxDiscountPct > 100) {
    throw new ValidationError('The discount limit is a whole number from 0 to 100');
  }
  return name;
}

/** Creates a role (no id) or updates one. The server checks the owner/manager rules. */
export async function saveRole(
  deps: BoDeps,
  a: { id?: string; name: string; permissions: Permission[]; maxDiscountPct: number; was?: RoleRow },
): Promise<RoleRow> {
  const name = check(a);
  const permissions = normalizePermissions(a.permissions);
  // A discount cap means nothing without the permission; keep the two in step.
  const maxDiscountPct = permissions.includes('manual_discount') ? a.maxDiscountPct : 0;
  const patch = { name, permissions, maxDiscountPct, updatedAt: deps.now().toISOString() };
  return mapRejected(async () => {
    if (a.id) {
      if (a.was) {
        const [now] = await deps.gw.select('shop_roles', { filters: [{ col: 'id', op: 'eq', value: a.id }], limit: 1 });
        assertUnchanged(snapshot(a.was), now && asRole(now), { ...a.was, name, permissions, maxDiscountPct });
      }
      const [row] = await deps.gw.update('shop_roles', toSnake(patch), [{ col: 'id', op: 'eq', value: a.id }]);
      if (!row) throw new ValidationError('That role no longer exists.');
      return asRole(row);
    }
    const [row] = await deps.gw.insert('shop_roles', [toSnake({ id: deps.newId(), ...patch })]);
    return asRole(row!);
  });
}

export async function deleteRole(deps: BoDeps, id: string): Promise<void> {
  await mapRejected(() => deps.gw.remove('shop_roles', [{ col: 'id', op: 'eq', value: id }]));
}

/** Staff counts per role id, for the Roles screen ("3 staff"). */
export async function roleUsage(deps: BoDeps): Promise<Map<string, number>> {
  const rows = await selectAll(deps.gw, 'staff', { filters: [{ col: 'active', op: 'eq', value: true }], order: [{ col: 'id' }] });
  const m = new Map<string, number>();
  for (const r of rows) if (typeof r.role_id === 'string') m.set(r.role_id, (m.get(r.role_id) ?? 0) + 1);
  return m;
}

/** Gives a manager a role (their back-office permissions become that role's), or null to restore everything. */
export async function setMemberRole(deps: BoDeps, a: { shopId: string; userId: string; roleId: string | null }): Promise<void> {
  await mapRejected(() => deps.gw.rpc('bo_set_member_role', { p_shop: a.shopId, p_user: a.userId, p_role_id: a.roleId }));
}

/** Sets a counter staff member's role. */
export async function setStaffRole(deps: BoDeps, staffId: string, roleId: string): Promise<void> {
  await mapRejected(() => deps.gw.rpc('bo_set_staff_role', { p_staff: staffId, p_role_id: roleId }));
}

export async function myPermissions(deps: BoDeps): Promise<MyPermissions> {
  const r = await deps.gw.rpc<{ role?: string; unrestricted?: boolean; permissions?: unknown } | null>('bo_my_permissions', {});
  const role = r?.role === 'owner' || r?.role === 'manager' ? r.role : 'none';
  return { role, unrestricted: r?.unrestricted === true, permissions: normalizePermissions(r?.permissions) };
}
